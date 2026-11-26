import {ApiError, FIGURE_FILE, UUID, integer, object, topicPaths} from './exam.mjs';

function valid(condition) {
    if (!condition) throw new ApiError('ข้อมูลรอบสอบในไฟล์สำรองไม่ถูกต้อง');
}

function string(value, max, min = 0) {
    return typeof value === 'string' && value.length >= min && value.length <= max;
}

function figures(value, allowEmptySlots = false) {
    valid(Array.isArray(value) && value.length <= 30);
    return value.map(figure => {
        if (allowEmptySlots && figure === null) return null;
        valid(object(figure) && typeof figure.file === 'string' && FIGURE_FILE.test(figure.file)
            && integer(figure.page, 1, 10000));
        const normalized = {file: figure.file, page: figure.page};
        if (figure.bbox !== undefined) {
            valid(Array.isArray(figure.bbox) && figure.bbox.length === 4 && figure.bbox.every(Number.isFinite));
            normalized.bbox = figure.bbox;
        }
        return normalized;
    });
}

function restoreQuestion(question, categories, paths) {
    valid(object(question));
    const result = {};
    for (const field of ['id', 'prompt', 'category', 'group', 'explanation']) {
        valid(string(question[field], 16000));
        result[field] = question[field];
    }
    for (const field of ['page', 'answer_page', 'number']) {
        valid(integer(question[field], 1, 10000));
        result[field] = question[field];
    }
    const {options, correct, curriculum, option_labels: labels} = question;
    valid(Array.isArray(options) && integer(options.length, 2, 5)
        && options.every(value => string(value, 4000) && (value || question.question_images?.length))
        && (correct === null || integer(correct, 0, options.length - 1)));
    result.options = options;
    result.correct = correct;

    if (curriculum !== undefined && curriculum !== null) {
        valid(Array.isArray(curriculum) && integer(curriculum.length, 1, 8));
        const expected = paths.get(curriculum.at(-1));
        valid(expected && expected.length === curriculum.length
            && expected.every((topic, index) => topic === curriculum[index])
            && (categories.includes(question.category) || expected.some(topic => categories.includes(topic))));
        result.curriculum = expected;
    } else {
        valid(categories.includes(question.category));
    }

    if (labels !== undefined && labels !== null) {
        valid(Array.isArray(labels) && labels.length === options.length
            && labels.every(label => string(label, 8, 1)) && new Set(labels).size === labels.length);
        result.option_labels = labels;
    }
    for (const field of ['source_pdf', 'source_set', 'shared_context', 'editorial_note', 'source_answer_label', 'review_reason']) {
        if (question[field] !== undefined && question[field] !== null) {
            valid(string(question[field], field === 'source_pdf' ? 260 : 16000));
            result[field] = question[field];
        }
    }
    for (const field of ['question_in_image', 'image_only']) {
        if (question[field] !== undefined) {
            valid(typeof question[field] === 'boolean');
            result[field] = question[field];
        }
    }
    for (const field of ['question_images', 'answer_images', 'option_images']) {
        if (question[field] !== undefined) {
            result[field] = figures(question[field], field === 'option_images');
            if (field === 'option_images') valid(result[field].length === options.length);
        }
    }
    if (correct === null) {
        valid(result.image_only === true && result.review_reason?.trim() && result.question_images?.length && result.answer_images?.length
            && result.option_images?.length === options.length && result.option_images.every(Boolean));
    }
    if (question.context_pages !== undefined) {
        valid(Array.isArray(question.context_pages) && question.context_pages.length <= 30
            && question.context_pages.every(page => integer(page, 1, 10000)));
        result.context_pages = question.context_pages;
    }
    if (question.curriculum_tags !== undefined) {
        valid(Array.isArray(question.curriculum_tags) && question.curriculum_tags.length <= 30
            && question.curriculum_tags.every(tag => string(tag, 200)));
        result.curriculum_tags = question.curriculum_tags;
    }
    if (question.source_option_labels !== undefined) {
        valid(Array.isArray(question.source_option_labels) && question.source_option_labels.length <= 5
            && question.source_option_labels.every(label => string(label, 8, 1)));
        result.source_option_labels = question.source_option_labels;
    }
    if (question.source_correct !== undefined) {
        valid(question.source_correct === null || integer(question.source_correct, 0, 4));
        result.source_correct = question.source_correct;
    }
    return result;
}

export function importBackup(data, now, curriculum) {
    if (data.version !== 1 || !Array.isArray(data.attempts)) {
        throw new ApiError('เลือกไฟล์สำรอง BAAC ที่มีรูปแบบถูกต้อง');
    }
    const paths = topicPaths(curriculum);
    return {
        attempts: data.attempts.map(row => {
            valid(object(row));
            const {id, started, deadline, finished, categories, questions, answers, flags} = row;
            valid(typeof id === 'string' && UUID.test(id)
                && integer(started, 0, now) && integer(deadline, started + 60, started + 21600)
                && integer(finished, started, Math.min(deadline, now))
                && Array.isArray(categories) && integer(categories.length, 1, 100)
                && categories.every(value => string(value, 200, 1))
                && Array.isArray(questions) && integer(questions.length, 1, 500)
                && object(answers) && object(flags));
            const restored = questions.map(question => restoreQuestion(question, categories, paths));
            for (const [position, value] of Object.entries(answers)) {
                valid(/^(?:0|[1-9]\d*)$/.test(position) && integer(+position, 0, restored.length - 1)
                    && integer(value, 0, restored[+position].options.length - 1));
            }
            for (const [position, value] of Object.entries(flags)) {
                valid(/^(?:0|[1-9]\d*)$/.test(position) && integer(+position, 0, restored.length - 1)
                    && typeof value === 'boolean');
            }
            return {id, started, deadline, finished, categories, questions: restored, answers, flags};
        }),
    };
}
