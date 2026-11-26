export class ApiError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

export const PRESETS = {
    aptitude: {count: 80, minutes: 90},
    specific: {count: 100, minutes: 120},
};
export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const FIGURE_FILE = /^[a-f0-9]{64}\.png$/;
const ACCURACY_SET = /^ความละเอียดแม่นยำ ชุดที่ [1-6]$/;
const LEGACY_ID = /^(?:aptitude-\d+|accuracy-[1-6]-\d+|specific-\d+-\d+|\d+-\d+-\d+)$/;
const FULL_PDF = '1.สรุปเนื้อหาและแนวข้อสอบพนักงานการเงิน 2569.pdf';
const EXTRACTED_PDF = 'BAAC เฉพาะโจทย์.pdf';
const ACTIVE_FIELDS = [
    'id', 'group', 'category', 'source_set', 'number', 'printed_page', 'prompt',
    'options', 'option_labels', 'option_images', 'question_images', 'question_in_image',
    'shared_context', 'printed_context_pages', 'curriculum', 'curriculum_tags', 'source_pdf',
    'image_only', 'unscored',
];

export function integer(value, min, max) {
    return Number.isSafeInteger(value) && min <= value && value <= max;
}

export function object(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function topicPaths(curriculum) {
    const paths = new Map();
    for (const node of curriculum) {
        const parent = paths.get(node.parent);
        paths.set(node.id, parent ? [...parent, node.id] : [node.id]);
    }
    return paths;
}

function printedPage(page, source) {
    if (source === EXTRACTED_PDF) {
        if (integer(page, 1, 124)) return page;
        if (integer(page, 125, 195)) return page + 219;
    }
    if (source === FULL_PDF && (integer(page, 6, 129) || integer(page, 349, 419))) {
        return page - 5;
    }
    return null;
}

export function references(question) {
    const source = question.source_pdf || (LEGACY_ID.test(question.id) ? FULL_PDF : null);
    const result = {
        ...question,
        source_pdf: source,
        printed_page: printedPage(question.page, source),
        printed_answer_page: printedPage(question.answer_page, source),
        printed_context_pages: (question.context_pages ?? [])
            .map(page => printedPage(page, source)).filter(page => page !== null),
    };
    for (const field of ['question_images', 'option_images', 'answer_images']) {
        if (Array.isArray(question[field])) {
            result[field] = question[field].map(figure => figure === null ? null : {
                file: figure.file, page: figure.page, bbox: figure.bbox,
                printed_page: printedPage(figure.page, source),
            });
        }
    }
    return result;
}

export function publicAttempt(attempt) {
    return {
        ...attempt,
        questions: attempt.questions.map(question => {
            const ref = references(question);
            if (question.correct === null) ref.unscored = true;
            else delete ref.unscored;
            if (attempt.finished !== null) return ref;
            return Object.fromEntries(ACTIVE_FIELDS
                .filter(field => Object.hasOwn(ref, field))
                .map(field => [field, ref[field]]));
        }),
    };
}

export function buildOverview(bank, curriculum) {
    const catalog = new Map(curriculum.map(node => [node.id, {...node, count: 0, review: 0, unscored: 0}]));
    const sets = new Map();
    let heldImages = 0;
    for (const {data, enabled} of bank) {
        const path = data.curriculum ?? [];
        if (!path.length) continue;
        for (const topic of path) {
            const node = catalog.get(topic);
            if (node) node[!enabled ? 'review' : data.correct === null ? 'unscored' : 'count']++;
        }
        if (!enabled) {
            if (data.image_only) heldImages++;
            continue;
        }
        if (data.correct !== null && path.includes('accuracy') && data.source_set) {
            if (!sets.has(data.source_set)) {
                sets.set(data.source_set, {id: data.source_set, label: data.source_set, count: 0, counts: {}});
            }
            const set = sets.get(data.source_set);
            set.count++;
            for (const topic of path) {
                set.counts[topic] = (set.counts[topic] ?? 0) + 1;
            }
        }
    }
    return {
        catalog: [...catalog.values()],
        accuracy_sets: [...sets.values()].sort((a, b) => a.id.localeCompare(b.id, 'th')),
        held_images: heldImages,
        presets: PRESETS,
    };
}

function balance(topics, capacities, count) {
    const allotment = new Map(topics.map(topic => [topic, 0]));
    while (count) {
        for (const topic of topics) {
            if (allotment.get(topic) < capacities.get(topic)) {
                allotment.set(topic, allotment.get(topic) + 1);
                if (--count === 0) break;
            }
        }
    }
    return allotment;
}

export function examPlan(bank, curriculum, data) {
    const paths = topicPaths(curriculum);
    const {categories, count, accuracy_sets: accuracySets = [], preset = false, include_unscored: includeUnscored = false} = data;
    if (!Array.isArray(categories) || !integer(categories.length, 1, 100)
        || categories.some(topic => !paths.has(topic))
        || !Array.isArray(accuracySets) || accuracySets.length > 6
        || accuracySets.some(set => typeof set !== 'string' || !ACCURACY_SET.test(set))
        || typeof preset !== 'boolean' || typeof includeUnscored !== 'boolean'
        || (!preset && !integer(count, 1, 500))) {
        throw new ApiError('ตรวจหมวดและจำนวนข้อสอบอีกครั้ง');
    }

    const selected = new Set(categories);
    if (categories.some(topic => paths.get(topic).slice(0, -1).some(parent => selected.has(parent)))) {
        throw new ApiError('เลือกหมวดหรือหัวข้อย่อยในสาขาเดียวกันอย่างใดอย่างหนึ่ง');
    }

    const ordered = curriculum.map(node => node.id).filter(topic => selected.has(topic));
    const pools = new Map(ordered.map(topic => [topic, []]));
    for (const {data: question, enabled} of bank) {
        const path = question.curriculum ?? [];
        const topic = path.find(node => selected.has(node));
        if (enabled && (includeUnscored || question.correct !== null) && topic && !(path.includes('accuracy') && accuracySets.length
            && !accuracySets.includes(question.source_set))) {
            pools.get(topic).push(question);
        }
    }

    const unavailable = 'จำนวนข้อที่พร้อมซ้อมในหมวดหรือชุดที่เลือกไม่เพียงพอ';
    if ([...pools.values()].some(pool => !pool.length)) throw new ApiError(unavailable);

    const subjects = new Map();
    const capacities = new Map();
    const available = new Map();
    const labels = new Map(curriculum.map(node => [node.id, node.label]));
    for (const [topic, pool] of pools) {
        const subject = paths.get(topic)[0];
        if (!Object.hasOwn(PRESETS, subject)) throw new Error('Unknown curriculum root');
        if (!subjects.has(subject)) subjects.set(subject, []);
        subjects.get(subject).push(topic);
        capacities.set(topic, pool.length);
        available.set(subject, (available.get(subject) ?? 0) + pool.length);
    }

    let counts;
    const roots = [...subjects.keys()];
    if (preset) {
        counts = new Map(roots.map(root => [root, Math.min(available.get(root), PRESETS[root].count)]));
    } else {
        if (count < ordered.length) throw new ApiError('จำนวนข้อต้องไม่น้อยกว่าจำนวนหมวดที่เลือก');
        if (count > [...available.values()].reduce((sum, size) => sum + size, 0)) throw new ApiError(unavailable);
        if (roots.length === 1) {
            counts = new Map([[roots[0], count]]);
        } else {
            const [first, second] = roots;
            const weight = PRESETS[first].count + PRESETS[second].count;
            const target = Math.floor((count * PRESETS[first].count + Math.floor(weight / 2)) / weight);
            const lower = Math.max(subjects.get(first).length, count - available.get(second));
            const upper = Math.min(available.get(first), count - subjects.get(second).length);
            const firstCount = Math.max(lower, Math.min(target, upper));
            counts = new Map([[first, firstCount], [second, count - firstCount]]);
        }
    }

    const allocation = (id, countValue, availableValue) => ({
        id, label: labels.get(id), count: countValue, available: availableValue,
    });
    const plan = {count: 0, subjects: [], topics: []};
    for (const [root, size] of counts) {
        plan.count += size;
        plan.subjects.push(allocation(root, size, available.get(root)));
        for (const [topic, allotment] of balance(subjects.get(root), capacities, size)) {
            plan.topics.push(allocation(topic, allotment, capacities.get(topic)));
        }
    }
    return {plan, pools};
}

export function sampleQuestions(plan, pools, curriculum, contextById) {
    const order = new Map(curriculum.map((node, index) => [node.id, index]));
    const selected = [];
    for (const {id, count} of plan.topics) {
        const pool = [...pools.get(id)];
        for (let index = 0; index < count; index++) {
            const swap = index + Math.floor(Math.random() * (pool.length - index));
            [pool[index], pool[swap]] = [pool[swap], pool[index]];
            const {context_id, ...question} = pool[index];
            if (context_id !== undefined && context_id !== null) {
                if (!contextById.has(context_id)) {
                    throw new ApiError('ไม่พบข้อมูลประกอบโจทย์ กรุณาตรวจคลังข้อสอบ');
                }
                question.shared_context = contextById.get(context_id);
            }
            selected.push(question);
        }
    }
    return selected.sort((a, b) => order.get(a.curriculum.at(-1)) - order.get(b.curriculum.at(-1)));
}
