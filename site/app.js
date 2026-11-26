'use strict';

const content = document.querySelector('#content');
const notice = document.querySelector('#notice');
const appNav = document.querySelector('#app-nav');
const appAccount = document.querySelector('#app-account');
const signOutControl = document.querySelector('#sign-out');
const cloud = window.BaacCloud;
const labels = 'กขคงจ';
const practiceLabel = 'ข้อซ้อมไม่คิดคะแนน';
let state = {catalog: [], history: [], active: null};
let attempt = null;
let position = 0;
let clockOffset = 0;
let currentView = 'setup';
let locked = false;
let filterMode = 'all';
let filterPeriod = 'all';
let dashboardChartObserver;

function el(tag, value, className) {
    const node = document.createElement(tag);
    if (value !== undefined) node.textContent = value;
    if (className) node.className = className;
    return node;
}

function box(className, ...children) {
    const node = el('div', undefined, className);
    node.append(...children);
    return node;
}

function button(title, callback, className = 'btn') {
    const node = el('button', title, className);
    node.type = 'button';
    node.addEventListener('click', callback);
    return node;
}

function message(text = '') {
    notice.textContent = text;
    notice.hidden = !text;
}

async function api(path, body) {
    const data = await cloud.request(path, body);
    if (data.now !== undefined) clockOffset = data.now * 1000 - Date.now() + 500;
    return data;
}

async function act(callback) {
    if (locked) return;
    locked = true;
    message();
    try {
        await callback();
    } catch (error) {
        if (error.name !== 'SignInRequired') message(connectionMessage(error));
    } finally {
        locked = false;
    }
}

function connectionMessage(error) {
    return error.name === 'TypeError' ? 'เชื่อมต่อเว็บซ้อมสอบไม่ได้ ตรวจอินเทอร์เน็ตแล้วลองอีกครั้ง' : error.message;
}

function setView(view, ...nodes) {
    const dashboardTransition = currentView !== view && [currentView, view].includes('dashboard');
    dashboardChartObserver?.disconnect();
    dashboardChartObserver = undefined;
    currentView = view;
    document.body.dataset.view = view;
    content.replaceChildren(...nodes);
    content.setAttribute('aria-busy', 'false');
    if (dashboardTransition) window.scrollTo(0, 0);
    document.querySelectorAll('nav button').forEach(node => {
        if (node.dataset.view === view || (['exam', 'held'].includes(view) && node.dataset.view === 'setup')) {
            node.setAttribute('aria-current', 'page');
        } else node.removeAttribute('aria-current');
    });
}

function heading(title, subtitle) {
    return box('head', el('h1', title), el('p', subtitle, 'muted'));
}

function curriculumCatalog() {
    const items = new Map();
    for (const item of state.catalog) {
        if (item.id) {
            items.set(item.id, {...item, count: item.count + (item.unscored ?? 0)});
        } else {
            // Keep pages usable while a previously started server is still running.
            const parent = 'legacy-' + item.group;
            if (!items.has(parent)) items.set(parent, {id: parent, label: item.group, parent: null, count: 0});
            items.get(parent).count += item.count;
            items.set(item.category, {id: item.category, label: item.category, parent, count: item.count});
        }
    }
    return items;
}

function curriculumNames(ids, catalog) {
    return ids.map(id => catalog.get(id)?.label || id).join(' → ');
}

function questionCurriculum(question) {
    return question.curriculum?.length ? question.curriculum : [question.category];
}

function isUnscored(question) {
    return question.unscored === true || question.correct === null;
}

function setup(preselected) {
    const catalog = curriculumCatalog();
    const subjectDefaults = new Map(Object.entries(state.presets ?? {}));
    const roots = [...catalog.values()].filter(item => !item.parent);
    const children = new Map();
    for (const item of catalog.values()) {
        if (!children.has(item.parent)) children.set(item.parent, []);
        children.get(item.parent).push(item);
    }
    const topLevel = roots.flatMap(root => children.get(root.id) ?? []);
    const total = roots.reduce((sum, item) => sum + item.count, 0);
    const countBlock = box('hero-count', el('strong', total), el('span', 'ข้อในคลัง'));
    const hero = box('hero', box('', el('h1', 'ซ้อมสอบพนักงานการเงิน'),
        el('p', 'ข้อสอบเรียงหมวดตามขอบเขต และสุ่มโจทย์ภายในแต่ละหมวด')), countBlock);
    const resume = state.active ? box('card between', el('strong', 'มีรอบสอบที่กำลังทำ'),
        button('กลับไปทำข้อสอบ', () => act(async () => openAttempt(await api('attempts/' + state.active.id))), 'btn primary')) : null;
    if (!total) {
        setView('setup', hero, box('card', el('p', 'คลังข้อสอบยังว่าง กรุณานำเข้าข้อสอบตามคู่มือ')));
        return;
    }
    const categoryCard = box('card');
    const chosen = new Set(preselected && catalog.has(preselected) ? [preselected] : topLevel.filter(item => item.count).map(item => item.id));
    const checks = new Map();
    const accuracySets = state.accuracy_sets ?? [];
    const sets = new Map();
    const count = numeric(1, 500, Math.min(20, total));
    const minutes = numeric(1, 360, 30);
    const availability = el('p', '', 'muted');
    const form = el('form', undefined, 'card setup-settings');
    const submit = el('button', 'เริ่มจับเวลา', 'btn primary full');
    const preview = box('exam-plan');
    const previewStatus = el('p', '', 'muted');
    previewStatus.setAttribute('role', 'status');
    const previewRows = box('plan-rows');
    preview.append(el('h3', 'จำนวนข้อในรอบนี้'), previewStatus, previewRows);
    const supportsPlan = roots.every(root => subjectDefaults.has(root.id));
    let usingPreset = supportsPlan;
    let previousScope;
    let pendingPlan;
    let planVersion = 0;

    function parentIds(id) {
        const parents = [];
        let parent = catalog.get(id)?.parent;
        while (parent) {
            parents.push(parent);
            parent = catalog.get(parent)?.parent;
        }
        return parents;
    }

    const parentsById = new Map([...catalog.keys()].map(id => [id, parentIds(id)]));
    const accuracyId = accuracySets.length && topLevel.find(item => item.label.includes('ละเอียดแม่นยำ'))?.id;
    const accuracyNode = id => Boolean(accuracyId && (id === accuracyId || parentsById.get(id).includes(accuracyId)));
    const selectedSets = () => [...sets].filter(([, input]) => input.checked).map(([id]) => id);
    const capacities = (item, setIds) => accuracyNode(item.id) && setIds.length
        ? accuracySets.filter(set => setIds.includes(set.id)).reduce((sum, set) => sum + (set.counts?.[item.id] ?? 0), 0)
        : item.count;
    const selected = setIds => [...catalog.values()].filter(item => chosen.has(item.id) && capacities(item, setIds));

    function requestBody() {
        const accuracy_sets = selectedSets();
        return {
            categories: selected(accuracy_sets).map(item => item.id),
            count: count.valueAsNumber,
            minutes: minutes.valueAsNumber,
            accuracy_sets,
            preset: usingPreset,
            include_unscored: true,
        };
    }

    function showPlan(plan) {
        previewStatus.textContent = 'รวม ' + plan.count + ' ข้อ';
        const list = (title, rows, showPath) => {
            const panel = box('plan-group', el('h4', title));
            const values = el('dl');
            for (const row of rows) {
                const label = showPath && catalog.has(row.id)
                    ? curriculumNames([...parentsById.get(row.id)].reverse().slice(1).concat(row.id), catalog)
                    : row.label;
                const numbers = el('dd', row.count + ' / ' + row.available + ' ข้อ');
                numbers.title = 'จัดให้ ' + row.count + ' ข้อ จากที่เลือกได้ ' + row.available + ' ข้อ';
                values.append(el('dt', label), numbers);
            }
            panel.append(values);
            return panel;
        };
        previewRows.replaceChildren(list('วิชา', plan.subjects, false), list('หมวดที่เลือก', plan.topics, true));
    }

    function updatePreview() {
        const version = ++planVersion;
        clearTimeout(pendingPlan);
        const parameters = requestBody();
        const picksUnavailable = parameters.categories.length !== chosen.size;
        const valid = parameters.categories.length && !picksUnavailable && count.validity.valid && minutes.validity.valid;
        submit.disabled = !valid || Boolean(state.active);
        if (!supportsPlan) return;
        previewRows.replaceChildren();
        if (!valid) {
            previewStatus.textContent = 'เลือกหมวดและระบุจำนวนข้อกับเวลาเพื่อดูจำนวนข้อรายหมวด';
            return;
        }
        previewStatus.textContent = 'กำลังจัดจำนวนข้อ…';
        submit.disabled = true;
        pendingPlan = setTimeout(async () => {
            if (!form.isConnected) return;
            try {
                const plan = await api('attempts/plan', parameters);
                if (version !== planVersion || !form.isConnected) return;
                if (parameters.preset) count.value = plan.count;
                showPlan(plan);
                submit.disabled = Boolean(state.active);
            } catch (error) {
                if (version === planVersion && form.isConnected) {
                    previewStatus.textContent = error.message === 'Failed to fetch'
                        ? 'เชื่อมต่อโปรแกรมไม่ได้ กรุณาลองปรับค่าการสอบใหม่'
                        : error.message;
                }
            }
        }, 180);
    }

    function sync() {
        const setIds = selectedSets();
        const topics = selected(setIds);
        const requested = [...chosen].map(id => catalog.get(id));
        const inSubject = (item, root) => item.id === root.id || parentsById.get(item.id).includes(root.id);
        const scope = roots.filter(root => requested.some(item => inSubject(item, root)));
        const scopeKey = scope.map(root => root.id).join('/');
        if (supportsPlan && scopeKey !== previousScope && scope.length) {
            usingPreset = true;
            minutes.value = scope.reduce((sum, root) => sum + subjectDefaults.get(root.id).minutes, 0);
        }
        previousScope = scopeKey;
        const unavailable = requested.filter(item => !capacities(item, setIds));
        const available = topics.reduce((sum, item) => sum + capacities(item, setIds), 0);
        for (const [id, {input, inventory}] of checks) {
            const item = catalog.get(id);
            const capacity = capacities(item, setIds);
            input.checked = chosen.has(id) || parentsById.get(id).some(parent => chosen.has(parent));
            input.indeterminate = !input.checked && [...chosen].some(child => parentsById.get(child).includes(id));
            input.disabled = !capacity && !input.checked;
            inventory.textContent = capacity + ' ข้อ' + (item.review ? ' · พักตรวจ ' + item.review : '');
            if (item.unscored) inventory.append(el('small', 'รวมข้อซ้อม ' + item.unscored, 'practice-count'));
        }
        const minimum = Math.max(1, topics.length);
        const maximum = Math.max(1, Math.min(500, available));
        count.min = minimum;
        count.max = maximum;
        if (usingPreset && available) {
            count.value = scope.reduce((sum, root) => {
                const capacity = topics.filter(item => inSubject(item, root))
                    .reduce((subtotal, item) => subtotal + capacities(item, setIds), 0);
                return sum + Math.min(subjectDefaults.get(root.id).count, capacity);
            }, 0);
        }
        if (count.valueAsNumber > Number(count.max)) count.value = count.max;
        if (count.valueAsNumber < minimum) count.value = minimum;
        availability.textContent = unavailable.length
            ? 'ชุดที่เลือกไม่มีข้อใน ' + unavailable.map(item => item.label).join(' · ')
            : available ? 'เลือก ' + topics.length + ' หมวด · จำนวนข้อที่ตั้งได้ ' + minimum + '–' + maximum
                : 'เลือกอย่างน้อยหนึ่งหมวดเพื่อเริ่มสอบ';
        updatePreview();
    }

    function setSelection(id, checked) {
        const ancestors = parentsById.get(id);
        for (const current of chosen) {
            if (current === id || parentsById.get(current).includes(id)) chosen.delete(current);
        }
        if (checked) {
            if (!ancestors.some(parent => chosen.has(parent))) chosen.add(id);
        } else {
            for (const [index, parent] of ancestors.entries()) {
                if (!chosen.delete(parent)) continue;
                const path = [id, ...ancestors];
                for (let depth = 0; depth <= index; depth++) {
                    for (const sibling of children.get(path[depth + 1]) ?? []) {
                        if (sibling.id !== path[depth] && capacities(sibling, selectedSets())) chosen.add(sibling.id);
                    }
                }
                break;
            }
        }
    }

    function buildTopic(item) {
        const input = el('input');
        input.type = 'checkbox';
        const label = el('label', undefined, 'category');
        const inventory = el('small', undefined, 'topic-inventory');
        label.append(input, el('span', item.label), inventory);
        checks.set(item.id, {input, inventory});
        input.addEventListener('change', () => {
            setSelection(item.id, input.checked);
            sync();
        });
        const descendants = children.get(item.id) ?? [];
        const row = box('topic-row', label);
        const branch = box('topic-branch', row);
        if (descendants.length) {
            const nested = box('topic-children', ...descendants.map(buildTopic));
            nested.hidden = !preselected || !parentsById.get(preselected)?.includes(item.id);
            const disclosure = button('หัวข้อย่อย', () => {
                nested.hidden = !nested.hidden;
                disclosure.setAttribute('aria-expanded', String(!nested.hidden));
            }, 'btn compact');
            disclosure.setAttribute('aria-label', 'หัวข้อย่อยของ ' + item.label);
            disclosure.setAttribute('aria-expanded', String(!nested.hidden));
            row.append(disclosure);
            branch.append(nested);
        }
        if (item.id === accuracyId) {
            const filter = el('details', undefined, 'set-filter');
            const instructions = el('p', 'ใช้ได้ทั้งหมวดหลักและหัวข้อย่อย เว้นว่างไว้เพื่อสุ่มจากทุกชุด', 'muted');
            const options = box('set-options');
            for (const set of accuracySets) {
                const check = el('input');
                check.type = 'checkbox';
                const option = el('label', undefined, 'set-choice');
                option.append(check, el('span', set.label.replace(/^ความละเอียดแม่นยำ\s*/, '') + ' · ' + set.count + ' ข้อ'));
                check.addEventListener('change', sync);
                sets.set(set.id, check);
                options.append(option);
            }
            filter.append(el('summary', 'เลือกชุดความละเอียดแม่นยำจากต้นฉบับ'), instructions, options);
            branch.append(filter);
        }
        return branch;
    }

    function selectTopLevel(items) {
        chosen.clear();
        for (const item of items) if (item.count) chosen.add(item.id);
        sync();
    }

    function applyPreset(ids) {
        usingPreset = true;
        minutes.value = ids.reduce((sum, id) => sum + subjectDefaults.get(id).minutes, 0);
        selectTopLevel(topLevel.filter(item => ids.includes(item.parent)));
    }

    for (const root of roots) {
        const topics = children.get(root.id) ?? [];
        const chapter = box('subject-picker',
            box('between', el('h3', root.label), button('เลือกเฉพาะวิชานี้', () => selectTopLevel(topics), 'btn compact')));
        chapter.append(...topics.map(buildTopic));
        categoryCard.append(chapter);
    }
    categoryCard.prepend(box('between', el('h2', 'เลือกหมวด'),
        box('row', button('เลือกทั้งหมด', () => selectTopLevel(topLevel)),
            button('ล้างการเลือก', () => { sets.forEach(input => { input.checked = false; }); selectTopLevel([]); }))));
    form.append(el('h2', 'ตั้งค่าการสอบ'));
    if (supportsPlan) {
        const defaults = box('preset-buttons');
        for (const [label, ids] of [['วิชาที่ 1', ['aptitude']], ['วิชาที่ 2', ['specific']],
            ['ทั้งสองวิชา', ['aptitude', 'specific']]]) {
            if (!ids.every(id => subjectDefaults.has(id))) continue;
            const limit = ids.reduce((sum, id) => sum + subjectDefaults.get(id).count, 0);
            const time = ids.reduce((sum, id) => sum + subjectDefaults.get(id).minutes, 0);
            defaults.append(button(label + ' · ' + limit + ' ข้อ / ' + time + ' นาที', () => applyPreset(ids), 'btn compact'));
        }
        form.append(el('h3', 'ตั้งค่าตามขอบเขตการสอบ'), defaults);
    }
    form.append(field('จำนวนข้อ', count), field('เวลา (นาที)', minutes), availability,
        ...(roots.some(root => root.unscored) ? [el('small', 'จำนวนข้ออาจรวมข้อซ้อมไม่คิดคะแนน', 'muted')] : []),
        ...(supportsPlan ? [preview] : []), submit);
    count.addEventListener('input', () => {
        usingPreset = false;
        updatePreview();
    });
    minutes.addEventListener('input', updatePreview);
    form.addEventListener('submit', event => {
        event.preventDefault();
        if (submit.disabled) return;
        act(async () => {
            state.active = await api('attempts', requestBody());
            openAttempt(state.active);
        });
    });
    sync();
    const held = state.held_images ? box('card between',
        el('strong', 'ข้อที่พักจากการคิดคะแนน ' + state.held_images + ' ข้อ'),
        button('ดูภาพข้อพักตรวจ', () => act(async () => heldReview(await api('questions/held-images'))))) : null;
    setView('setup', hero, ...(resume ? [resume] : []), ...(held ? [held] : []), box('layout', categoryCard, form));
}

function numeric(min, max, value) {
    const input = el('input');
    input.type = 'number';
    input.required = true;
    input.min = min;
    input.max = max;
    input.value = value;
    return input;
}

function field(title, input) {
    const label = el('label', undefined, 'field');
    label.append(el('span', title), input);
    return label;
}

function duration(seconds) {
    const two = n => String(n).padStart(2, '0');
    return two(Math.floor(seconds / 60)) + ':' + two(seconds % 60);
}

function optionLabel(question, index) {
    return question.option_labels?.[index] ?? labels[index];
}

function printedPage(value) {
    return value === null || value === undefined || value === '' ? '' : 'หน้าพิมพ์ ' + value;
}

function questionReference(question, includeAnswer = false) {
    const parts = [question.source_pdf || 'PDF ต้นฉบับ',
        printedPage(question.printed_page) || 'ไม่พบเลขหน้าที่พิมพ์',
        'ข้อเดิม ' + question.number];
    if (question.source_set) parts.push(question.source_set);
    if (includeAnswer && printedPage(question.printed_answer_page)) {
        parts.push('เฉลย ' + printedPage(question.printed_answer_page));
    }
    return el('p', parts.join(' · '), 'muted source-reference');
}

function optionBody(question, index) {
    const option = question.options[index] || 'ดูตัวเลือกในภาพ';
    const figure = question.option_images?.[index];
    if (!figure) return el('span', option);
    const file = cloud.figureUrl(figure);
    const alt = question.image_only ? optionLabel(question, index) + '. ' + option : option;
    if (!file) return el('span', alt);
    const image = el('img', undefined, 'choice-figure');
    image.alt = alt;
    image.referrerPolicy = 'no-referrer';
    image.addEventListener('error', () => image.replaceWith(el('span', image.alt)));
    image.src = file;
    const printed = String(figure.printed_page) === String(question.printed_page)
        ? '' : printedPage(figure.printed_page);
    return box('choice-media', image, ...(printed ? [el('small', printed)] : []));
}

function optionContents(question, index) {
    const body = optionBody(question, index);
    return question.image_only && question.option_images?.[index]
        ? [body]
        : [el('span', optionLabel(question, index) + '.', 'choice'), body];
}

function pdfFigures(figures, description) {
    return (figures ?? []).map((figure, index) => {
        const file = cloud.figureUrl(figure);
        const printed = printedPage(figure.printed_page);
        const alt = description + ' จาก PDF' + (printed ? ' ' + printed : '');
        const fallback = 'เปิดภาพจาก PDF' + (printed ? ' ' + printed : '') + ' ไม่ได้';
        const container = el('figure', undefined, 'pdf-figure');
        if (!file) {
            container.append(el('figcaption', fallback, 'muted'));
            return container;
        }
        const image = el('img');
        image.alt = alt;
        image.loading = 'lazy';
        image.decoding = 'async';
        image.referrerPolicy = 'no-referrer';
        const link = el('a');
        link.href = file;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.setAttribute('aria-label', 'เปิดภาพขนาดเต็ม ' + alt + ' ส่วนที่ ' + (index + 1));
        link.append(image);
        const caption = el('figcaption', (printed || 'ภาพจาก PDF') + ' · คลิกภาพเพื่อขยาย', 'muted');
        image.addEventListener('error', () => {
            link.hidden = true;
            caption.textContent = fallback;
        });
        image.src = file;
        container.append(link, caption);
        return container;
    });
}

function questionContent(question) {
    const hasImages = Boolean(question.question_images?.length);
    const prompt = question.prompt || (hasImages ? 'ดูโจทย์จากภาพต้นฉบับด้านล่าง' : '');
    const nodes = [];
    if (question.shared_context) {
        const context = box('shared-context', el('h3', 'ข้อมูลประกอบโจทย์'), el('p', question.shared_context));
        const pages = (question.printed_context_pages ?? []).map(printedPage).filter(Boolean);
        if (pages.length) context.append(el('small', pages.join(' · ')));
        nodes.push(context);
    }
    if (!question.image_only || !hasImages) nodes.push(el('p', prompt, 'question'));
    nodes.push(...pdfFigures(question.question_images, 'ส่วนประกอบของโจทย์'));
    return nodes;
}

function openAttempt(data) {
    attempt = data;
    if (data.finished !== null) {
        state.active = null;
        return results(data);
    }
    state.active = data;
    const firstBlank = data.questions.findIndex((_, index) => data.answers[index] === undefined);
    position = Math.max(0, firstBlank);
    exam();
}

async function change(action, value) {
    const data = await api('attempts/' + attempt.id + '/' + action, {position, value});
    if (data.finished !== null) {
        openAttempt(data);
    } else {
        attempt = data;
        state.active = data;
        exam();
    }
}

function exam() {
    const q = attempt.questions[position];
    const catalog = curriculumCatalog();
    const total = attempt.questions.length;
    const practiceCount = attempt.questions.filter(isUnscored).length;
    const choices = el('fieldset');
    choices.append(el('legend', 'เลือกคำตอบ'));
    q.options.forEach((_, index) => {
        const selected = attempt.answers[position] === index;
        const label = el('label', undefined, 'option' + (selected ? ' selected' : ''));
        const radio = el('input');
        radio.type = 'radio';
        radio.name = 'answer';
        radio.checked = selected;
        radio.onclick = event => {
            event.preventDefault();
            act(() => change('answer', index));
        };
        label.append(radio, ...optionContents(q, index));
        choices.append(label);
    });
    const previous = button('ข้อก่อนหน้า', () => { position--; exam(); });
    previous.disabled = position === 0;
    const next = button('ข้อถัดไป', () => { position++; exam(); });
    next.disabled = position + 1 === total;
    const clear = button('ล้างคำตอบ', () => act(() => change('answer', null)));
    clear.disabled = attempt.answers[position] === undefined;
    const timer = el('span', '', 'timer');
    timer.id = 'timer';
    const groups = box('question-groups');
    let currentGroup;
    let grid;
    attempt.questions.forEach((item, index) => {
        const path = questionCurriculum(item);
        const group = path.slice(0, 2).join('/');
        if (group !== currentGroup) {
            currentGroup = group;
            grid = box('grid');
            groups.append(box('question-group', el('h3', curriculumNames(path.slice(0, 2), catalog)), grid));
        }
        const flagged = attempt.flags[index];
        const answered = attempt.answers[index] !== undefined;
        const tile = button(index + 1, () => { position = index; exam(); },
            'tile' + (answered ? ' answered' : '') + (flagged ? ' flagged' : '') + (index === position ? ' current' : ''));
        tile.setAttribute('aria-label', 'ข้อ ' + (index + 1) + (answered ? ' ตอบแล้ว' : ' ยังว่าง')
            + (flagged ? ' ปักธง' : '') + (isUnscored(item) ? ' ' + practiceLabel : ''));
        if (index === position) tile.setAttribute('aria-current', 'step');
        grid.append(tile);
    });
    const side = box('card exam-index', el('h2', 'ข้อสอบทั้งหมด'),
        el('p', 'ตอบแล้ว ' + Object.keys(attempt.answers).length + ' จาก ' + total + ' ข้อ', 'muted'),
        ...(practiceCount ? [el('small', practiceLabel + ' ' + practiceCount + ' ข้อ', 'muted')] : []),
        groups, button('ส่งข้อสอบ', confirmFinish, 'btn primary full'));
    const badges = box('row', el('span', curriculumNames(questionCurriculum(q), catalog), 'badge'));
    if (isUnscored(q)) badges.append(el('span', practiceLabel, 'badge practice'));
    const question = box('card', box('between', badges,
        button(attempt.flags[position] ? 'เอาธงออก' : 'ปักธงข้อนี้', () => act(() => change('flag', !attempt.flags[position])))),
        questionReference(q), ...questionContent(q), choices, box('between', previous, clear, next));
    setView('exam', box('head between', el('h1', 'ข้อ ' + (position + 1) + ' / ' + total), timer), box('layout', question, side));
    updateTimer();
}

function confirmFinish() {
    const blank = attempt.questions.length - Object.keys(attempt.answers).length;
    const dialog = el('dialog');
    const close = () => { dialog.close(); dialog.remove(); };
    dialog.append(el('h2', 'ส่งข้อสอบรอบนี้'),
        el('p', blank ? 'ยังมีข้อที่เว้นว่าง ' + blank + ' ข้อ' : 'ตอบครบทุกข้อแล้ว'),
        box('row item', button('กลับไปทำต่อ', close),
            button('ยืนยันส่งข้อสอบ', () => { close(); act(() => change('finish')); }, 'btn primary')));
    dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
    content.append(dialog);
    dialog.showModal();
}

function updateTimer() {
    const timer = document.querySelector('#timer');
    if (!timer || !attempt) return;
    const seconds = Math.max(0, Math.ceil((attempt.deadline * 1000 - Date.now() - clockOffset) / 1000));
    timer.textContent = 'เหลือ ' + duration(seconds);
    timer.classList.toggle('urgent', seconds <= 60);
    if (seconds === 0) act(async () => {
        const data = await api('attempts/' + attempt.id);
        if (data.finished !== null) openAttempt(data);
    });
}

function totals(stats) {
    return Object.values(stats).reduce((sum, item) => ({
        correct: sum.correct + item.correct, total: sum.total + item.total, answered: sum.answered + item.answered,
    }), {correct: 0, total: 0, answered: 0});
}

function percentage(value, count) {
    return count ? Math.round(100 * value / count) : 0;
}

function metric(label, value) {
    return box('card metric', el('small', label), el('strong', value));
}

function examScoreText(correct, total) {
    return total ? correct + ' / ' + total : 'ไม่มีคะแนน';
}

function resultTopics(data, catalog) {
    const topics = new Map();
    data.questions.forEach((q, index) => {
        if (isUnscored(q)) return;
        const path = questionCurriculum(q);
        const selected = data.answers[index];
        path.forEach((id, depth) => {
            if (!topics.has(id)) topics.set(id, {id, path: path.slice(0, depth + 1), total: 0, wrong: 0, blank: 0, correct: 0});
            const topic = topics.get(id);
            topic.total++;
            if (selected === undefined) topic.blank++;
            else if (selected === q.correct) topic.correct++;
            else topic.wrong++;
        });
    });
    const order = new Map([...catalog.keys()].map((id, index) => [id, index]));
    const rank = id => order.get(id) ?? Number.MAX_SAFE_INTEGER;
    return [...topics.values()].sort((a, b) => rank(a.id) - rank(b.id));
}

function resultBreakdown(topics, catalog, showMissed) {
    const panel = box('card', el('h2', 'ผลสอบแยกตามวิชาและหมวด'));
    if (!topics.length) {
        panel.append(el('p', 'รอบนี้ไม่มีข้อที่คิดคะแนน', 'muted'));
        return panel;
    }
    panel.append(el('small', 'ขึ้น “ควรฝึกเพิ่ม” เมื่อถูกต่ำกว่า 60% และมีข้อที่คิดคะแนนในหัวข้อนั้นอย่างน้อย 5 ข้อ', 'muted'));
    for (const topic of topics) {
        const rate = percentage(topic.correct, topic.total);
        const weak = topic.total >= 5 && topic.correct / topic.total < .6;
        const badge = weak ? 'ควรฝึกเพิ่ม' : topic.total < 5 ? 'ข้อมูลยังน้อย' : '';
        const kind = topic.path.length === 1 ? ' topic-subject' : ' topic-depth-' + Math.min(4, topic.path.length);
        const label = catalog.get(topic.id)?.label || topic.id;
        const header = box('row', el('strong', label),
            ...(badge ? [el('span', badge, 'badge ' + (weak ? 'low' : 'neutral'))] : []));
        const score = el('small', 'ถูก ' + topic.correct + '/' + topic.total + ' (' + rate + '%) · ผิด ' +
            topic.wrong + ' · เว้น ' + topic.blank);
        const actions = box('row');
        if (topic.wrong || topic.blank) actions.append(button('ดูข้อที่พลาด', () => showMissed(topic.id), 'btn compact'));
        if (catalog.get(topic.id)?.count && catalog.get(topic.id).parent) {
            actions.append(button('ซ้อมหมวดนี้', () => setup(topic.id), 'btn compact'));
        }
        panel.append(box('item between result-topic' + kind, box('', header, score), actions));
    }
    return panel;
}

function unscoredFeedback(question, selected) {
    const answer = selected === undefined ? 'เว้นว่าง' : 'ตัวเลือก ' + optionLabel(question, selected);
    const printed = typeof question.source_answer_label === 'string'
        ? /^([กขคงจ])\.?$/.exec(question.source_answer_label.trim())?.[1]
        : undefined;
    return box('practice-feedback', el('p', 'คำตอบของคุณ · ' + answer),
        el('p', printed ? 'ตัวเลือกเฉลยที่พิมพ์ไว้ในต้นฉบับ · ' + printed : 'ต้นฉบับไม่ระบุตัวเลือกเฉลย'),
        ...(question.review_reason ? [el('p', question.review_reason, 'muted')] : []),
        ...pdfFigures(question.answer_images, 'ภาพเฉลยตามต้นฉบับ'));
}

function results(data) {
    const catalog = curriculumCatalog();
    const score = {total: 0, answered: 0, correct: 0, practice: 0};
    data.questions.forEach((question, index) => {
        if (isUnscored(question)) {
            score.practice++;
            return;
        }
        score.total++;
        const selected = data.answers[index];
        if (selected !== undefined) {
            score.answered++;
            if (selected === question.correct) score.correct++;
        }
    });
    const {total, answered, correct, practice} = score;
    const summary = box('metrics', metric('คะแนน', examScoreText(correct, total)),
        metric('ตอบถูก', total ? percentage(correct, total) + '%' : '—'), metric('ตอบผิด', answered - correct),
        metric('เว้นว่าง', total - answered), metric('เวลาที่ใช้', duration(data.finished - data.started)),
        ...(practice ? [metric(practiceLabel, practice)] : []));
    const topics = resultTopics(data, catalog);
    const filter = select([['all', 'ทุกข้อ'], ['missed', 'ข้อผิดและข้อเว้นว่าง'], ['wrong', 'เฉพาะข้อผิด'], ['blank', 'เฉพาะข้อเว้นว่าง'],
        ...(practice ? [['practice', practiceLabel]] : [])]);
    const topicFilter = select([['', 'ทุกหมวด'], ...topics.map(topic => [topic.id, curriculumNames(topic.path, catalog)])]);
    const reviews = box('reviews');
    const reviewHeader = box('between item', el('h2', 'ทบทวนคำตอบ'),
        box('row review-filters', field('แสดง', filter), field('หมวด', topicFilter)));
    function draw() {
        reviews.replaceChildren();
        data.questions.forEach((q, index) => {
            const selected = data.answers[index];
            const blank = selected === undefined;
            const unscored = isUnscored(q);
            const right = !unscored && !blank && selected === q.correct;
            const path = questionCurriculum(q);
            if (topicFilter.value && !path.includes(topicFilter.value)) return;
            if (unscored ? !['all', 'practice'].includes(filter.value) : filter.value === 'practice') return;
            if ((filter.value === 'wrong' && (blank || right)) || (filter.value === 'blank' && !blank)
                || (filter.value === 'missed' && right)) return;
            const badge = unscored ? el('span', practiceLabel, 'badge practice')
                : el('span', blank ? 'เว้นว่าง' : right ? 'ตอบถูก' : 'ตอบผิด', 'badge' + (right ? '' : ' low'));
            const item = box('card', box('between', el('strong', 'ข้อ ' + (index + 1) + ' · ' + curriculumNames(path, catalog)),
                badge), questionReference(q, true), ...questionContent(q));
            q.options.forEach((_, i) => {
                if (unscored) {
                    item.append(box('option' + (i === selected ? ' practice-selected' : ''), ...optionContents(q, i)));
                    return;
                }
                const klass = i === q.correct ? ' correct' : i === selected ? ' wrong' : '';
                item.append(box('option' + klass, ...optionContents(q, i),
                    ...((i === selected || i === q.correct) ? [el('small', (i === selected ? 'คำตอบของคุณ' : '') +
                        (i === selected && i === q.correct ? ' · ' : '') + (i === q.correct ? 'เฉลย' : ''))] : [])));
            });
            if (unscored) {
                item.append(unscoredFeedback(q, selected));
            } else {
                item.append(...(q.editorial_note ? [el('p', 'ปรับจากต้นฉบับ · ' + q.editorial_note, 'muted')] : []),
                    ...(q.image_only ? [] : [el('p', q.explanation || 'ต้นฉบับระบุคำตอบโดยไม่มีคำอธิบาย')]),
                    ...pdfFigures(q.answer_images, 'เฉลยจากต้นฉบับ'));
            }
            reviews.append(item);
        });
        if (!reviews.childElementCount) reviews.append(box('card', el('p', 'ไม่มีข้อในตัวกรองนี้')));
    }
    filter.addEventListener('change', draw);
    topicFilter.addEventListener('change', draw);
    const breakdown = resultBreakdown(topics, catalog, id => {
        topicFilter.value = id;
        filter.value = 'missed';
        draw();
        reviewHeader.scrollIntoView({block: 'start'});
        filter.focus({preventScroll: true});
    });
    draw();
    setView('history', heading('ผลสอบ', date(data.finished)), summary, breakdown, reviewHeader, reviews);
}

function heldReview(questions) {
    const page = [box('between', heading('ข้อพักตรวจ', 'ดูภาพจาก PDF ต้นฉบับเพื่อทบทวน'),
        button('กลับไปหน้าซ้อมสอบ', () => navigate('setup')))];
    for (const q of questions) {
        const source = el('h2', curriculumNames(questionCurriculum(q), curriculumCatalog()));
        const choices = q.options.map((_, index) => box('option', ...optionContents(q, index)));
        page.push(box('card', source, questionReference(q, true), ...questionContent(q), ...choices,
            ...pdfFigures(q.answer_images, 'ข้อความเฉลยตามต้นฉบับ')));
    }
    setView('held', ...page);
}

function date(seconds) {
    return new Intl.DateTimeFormat('th-TH', {dateStyle: 'medium', timeStyle: 'short'}).format(new Date(seconds * 1000));
}

function select(options) {
    const control = el('select');
    options.forEach(([value, title]) => {
        const option = el('option', title);
        option.value = value;
        control.append(option);
    });
    return control;
}

function clearHistoryButton(render) {
    const control = button('ล้างประวัติการสอบ', () => act(async () => {
        const preview = await api('history/clear-preview', {});
        if (!preview.count) {
            state = await api('overview');
            render();
            message('ไม่มีประวัติการสอบให้ล้าง');
            return;
        }
        confirmClearHistory(preview, render);
    }), 'btn danger-outline');
    control.disabled = !state.history.length;
    return control;
}

function confirmClearHistory(preview, render) {
    const phrase = 'ล้างประวัติ';
    const dialog = el('dialog', undefined, 'clear-dialog');
    const title = el('h2', 'ล้างประวัติการสอบ');
    title.id = 'clear-history-title';
    dialog.setAttribute('aria-labelledby', title.id);
    let pending = false;
    const close = () => { dialog.close(); dialog.remove(); };
    dialog.addEventListener('cancel', event => {
        event.preventDefault();
        if (!pending) close();
    });
    dialog.append(title, el('p', 'ลบผลสอบที่เสร็จแล้ว ' + preview.count + ' รอบและล้างสถิติในแดชบอร์ด'),
        el('p', 'รอบสอบที่กำลังทำและคลังข้อสอบจะยังอยู่', 'muted'),
        box('row dialog-actions', button('ยกเลิก', close), button('ดำเนินการต่อ', showFinalStep, 'btn danger-outline')));
    content.append(dialog);
    dialog.showModal();

    function showFinalStep() {
        title.textContent = 'ยืนยันลบ ' + preview.count + ' รอบถาวร';
        const input = el('input');
        input.type = 'text';
        input.autocomplete = 'off';
        const cancel = button('ยกเลิก', close);
        const feedback = el('p', '', 'dialog-error');
        feedback.setAttribute('role', 'alert');
        const confirm = button('ยืนยันล้างประวัติถาวร', async () => {
            if (pending || input.value !== phrase) return;
            pending = true;
            input.disabled = cancel.disabled = confirm.disabled = true;
            feedback.textContent = '';
            try {
                const response = await api('history/clear', {token: preview.token, phrase: input.value});
                close();
                state.history = [];
                try { state = await api('overview'); } catch { /* Keep the confirmed deletion visible while offline. */ }
                filterMode = 'all';
                render();
                message('ล้างประวัติแล้ว ' + response.deleted + ' รอบ');
            } catch (error) {
                input.disabled = cancel.disabled = false;
                feedback.textContent = error.message + ' หากต้องการลองใหม่ ให้ยกเลิกแล้วเปิดหน้าต่างยืนยันอีกครั้ง';
            } finally {
                pending = false;
            }
        }, 'btn danger');
        confirm.disabled = true;
        input.addEventListener('input', () => { confirm.disabled = pending || input.value !== phrase; });
        dialog.replaceChildren(title,
            el('p', 'การลบนี้ย้อนกลับไม่ได้ หากต้องการเก็บข้อมูลไว้ ให้ส่งออกประวัติก่อน'),
            field('พิมพ์ “' + phrase + '” เพื่อยืนยัน', input), feedback, box('row dialog-actions', cancel, confirm));
        input.focus();
    }
}

function confirmDeleteHistory(row, info) {
    const dialog = el('dialog', undefined, 'clear-dialog');
    const finished = date(row.finished);
    const title = el('h2', 'ลบรอบสอบนี้');
    title.id = 'delete-history-title';
    const score = info.total ? 'คะแนน ' + examScoreText(info.correct, info.total) : 'ไม่มีคะแนน';
    const description = el('p', finished + ' · ' + score + (row.unscored ? ' · ' + practiceLabel + ' ' + row.unscored + ' ข้อ' : ''));
    description.id = 'delete-history-description';
    const warning = el('p', 'ผลรอบนี้จะถูกนำออกจากประวัติและการคำนวณสถิติในแดชบอร์ด การลบนี้ย้อนกลับไม่ได้', 'muted');
    warning.id = 'delete-history-warning';
    const feedback = el('p', '', 'dialog-error');
    feedback.setAttribute('role', 'alert');
    dialog.setAttribute('aria-labelledby', title.id);
    dialog.setAttribute('aria-describedby', description.id + ' ' + warning.id);
    let pending = false;
    const close = () => { dialog.close(); dialog.remove(); };
    const cancel = button('ยกเลิก', close);
    const confirm = button('ยืนยันลบรอบนี้', async () => {
        if (pending) return;
        pending = true;
        cancel.disabled = confirm.disabled = true;
        confirm.textContent = 'กำลังลบ…';
        feedback.textContent = '';
        try {
            const response = await api('history/delete', {id: row.id});
            if (!dialog.isConnected) return;
            state.history = state.history.filter(entry => entry.id !== row.id);
            try {
                const overview = await api('overview');
                if (dialog.isConnected) state = overview;
            } catch { /* Keep the confirmed change until the next successful reload. */ }
            if (!dialog.isConnected) return;
            close();
            history();
            const heading = content.querySelector('h1');
            heading.tabIndex = -1;
            heading.focus({preventScroll: true});
            message(response.deleted ? 'ลบรอบสอบเรียบร้อยแล้ว' : 'รอบสอบนี้ไม่อยู่ในประวัติแล้ว');
        } catch (error) {
            if (dialog.isConnected) {
                feedback.textContent = error.name === 'TypeError'
                    ? 'เชื่อมต่อไม่ได้ กรุณาลองลบรอบสอบอีกครั้ง'
                    : error.message;
            }
        } finally {
            pending = false;
            cancel.disabled = confirm.disabled = false;
            confirm.textContent = 'ยืนยันลบรอบนี้';
        }
    }, 'btn danger');
    dialog.addEventListener('cancel', event => {
        event.preventDefault();
        if (!pending) close();
    });
    dialog.append(title, description, warning, feedback, box('row dialog-actions', cancel, confirm));
    content.append(dialog);
    dialog.showModal();
    cancel.focus();
}

function history() {
    const catalog = curriculumCatalog();
    const list = box('card');
    const input = el('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.hidden = true;
    input.addEventListener('change', () => act(async () => {
        const file = input.files[0];
        if (!file) return;
        if (file.size > 32_000_000) throw new Error('ไฟล์สำรองมีขนาดเกิน 32 MB');
        let data;
        try { data = JSON.parse(await file.text()); }
        catch { throw new Error('เปิดไฟล์สำรอง JSON ไม่ได้'); }
        const response = await api('backup', data);
        state = await api('overview');
        history();
        message('นำเข้าผลสอบ ' + response.imported + ' รอบ');
    }));
    const exportButton = button('ส่งออกประวัติ', () => act(async () => {
        const backup = await api('backup');
        const objectUrl = URL.createObjectURL(new Blob([JSON.stringify(backup)], {type: 'application/json'}));
        const link = el('a');
        link.href = objectUrl;
        link.download = 'baac-exam-backup-' + new Date().toISOString().slice(0, 10) + '.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    }));
    list.append(box('between', el('h2', 'รอบที่ทำเสร็จแล้ว'),
        box('row', exportButton, button('นำเข้าประวัติ', () => input.click()), clearHistoryButton(history), input)));
    if (!state.history.length) list.append(el('p', 'ยังไม่มีประวัติ เมื่อส่งข้อสอบแล้วผลจะปรากฏที่นี่', 'muted'));
    state.history.forEach(row => {
        const info = totals(row.stats);
        const remove = button('ลบรอบนี้', () => confirmDeleteHistory(row, info), 'btn danger-outline');
        remove.setAttribute('aria-label', 'ลบรอบนี้ ' + date(row.finished));
        list.append(box('between item history-row', box('', el('strong', date(row.finished)),
            el('p', row.categories.length === 1 ? curriculumNames(row.categories, catalog) : 'สอบรวม ' + row.categories.length + ' หมวด', 'muted'),
            el('small', 'ใช้เวลา ' + duration(row.finished - row.started) + ' · เว้นว่าง ' + (info.total - info.answered) + ' ข้อ'
                + (row.unscored ? ' · ' + practiceLabel + ' ' + row.unscored + ' ข้อ' : ''))),
            box('row history-actions', el('strong', examScoreText(info.correct, info.total)), button('ดูผลสอบ',
                () => act(async () => results(await api('attempts/' + row.id)))), remove)));
    });
    setView('history', heading('ประวัติการสอบ', 'เปิดผลและทบทวนคำตอบของแต่ละรอบ'), list);
}

function dashboardKpi(icon, label, value, note, tone) {
    const mark = el('span', icon, 'dash-icon ' + tone);
    mark.setAttribute('aria-hidden', 'true');
    return box('dash-kpi', box('dash-kpi-top', mark, el('span', label, 'dash-kpi-label')),
        el('strong', value, 'dash-kpi-number'), el('p', note, 'dash-kpi-note'));
}

function dashboardPanel(title, subtitle, extra) {
    const titleBlock = box('', el('h2', title), ...(subtitle ? [el('p', subtitle, 'dash-panel-sub')] : []));
    return box('dash-panel', box('dash-panel-head', titleBlock, ...(extra ? [extra] : [])));
}

function topicResults(rows, catalog) {
    const groups = new Map();
    for (const row of rows) {
        for (const [id, item] of Object.entries(row.stats)) {
            if (!groups.has(id)) groups.set(id, {id, correct: 0, answered: 0, total: 0});
            const group = groups.get(id);
            group.correct += item.correct;
            group.answered += item.answered;
            group.total += item.total;
        }
    }
    return [...groups.values()].map(group => {
        const path = [group.id];
        while (catalog.get(path[0])?.parent) path.unshift(catalog.get(path[0]).parent);
        const ratio = group.answered ? group.correct / group.answered : 0;
        const status = group.answered < 10 ? 'light' : ratio >= .8 ? 'strong' : ratio < .6 ? 'weak' : 'steady';
        return {...group, path, ratio, status};
    });
}

function createTrend(rows) {
    const values = rows.map(row => {
        const score = totals(row.stats);
        return {...row, score, rate: percentage(score.correct, score.total)};
    }).filter(row => row.score.total).slice(0, 10).reverse();
    const latest = values.at(-1);
    const panel = dashboardPanel('แนวโน้มคะแนน', 'คะแนนเทียบกับจำนวนข้อที่คิดคะแนนในแต่ละรอบ',
        latest ? el('span', 'ล่าสุด ' + latest.rate + '%', 'dash-panel-badge') : null);
    if (!latest) {
        panel.append(el('p', rows.length ? 'รอบที่เลือกไม่มีข้อที่คิดคะแนน' : 'ยังไม่มีผลสอบในช่วงที่เลือก', 'dash-empty'));
        return {panel};
    }

    const canvas = el('canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'กราฟคะแนน ' + values.length + ' รอบล่าสุด ดูตัวเลขได้ในข้อมูลใต้กราฟ');
    const stage = box('dash-chart-stage', canvas);
    const selected = el('p', '', 'dash-chart-selection');
    const details = el('details', undefined, 'dash-chart-details');
    const entries = el('ol');
    for (const row of values) {
        entries.append(el('li', date(row.finished) + ' · ' + row.rate + '% · ถูก ' + row.score.correct + ' / ' + row.score.total + ' ข้อ'));
    }
    details.append(el('summary', 'ดูข้อมูล ' + values.length + ' รอบล่าสุด'), entries);
    panel.append(stage, selected, details);

    let selectedIndex = values.length - 1;
    function setPoint(index) {
        selectedIndex = index;
        const row = values[index];
        selected.textContent = 'รอบ ' + (index + 1) + ' · ' + date(row.finished) + ' · ' + row.rate + '%';
    }

    function plot() {
        const width = stage.clientWidth;
        const height = stage.clientHeight;
        const context = canvas.getContext('2d');
        if (!width || !height || !context) return;
        const scale = Math.min(devicePixelRatio || 1, 2);
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        context.scale(scale, scale);
        const left = 38, right = width - 19, top = 17, bottom = height - 33;
        const x = i => values.length === 1 ? (left + right) / 2 : left + i * (right - left) / (values.length - 1);
        const y = rate => bottom - rate * (bottom - top) / 100;

        context.font = '11px Tahoma, sans-serif';
        context.textBaseline = 'middle';
        context.strokeStyle = '#e6edf7';
        context.fillStyle = '#526584';
        context.textAlign = 'right';
        for (let mark = 0; mark <= 100; mark += 25) {
            const position = y(mark);
            context.beginPath();
            context.moveTo(left, position);
            context.lineTo(right, position);
            context.stroke();
            context.fillText(mark + '%', left - 7, position);
        }

        if (values.length > 1) {
            const area = context.createLinearGradient(0, top, 0, bottom);
            area.addColorStop(0, '#dce8ff');
            area.addColorStop(1, '#f7faff');
            context.beginPath();
            context.moveTo(x(0), bottom);
            values.forEach((item, i) => context.lineTo(x(i), y(item.rate)));
            context.lineTo(x(values.length - 1), bottom);
            context.closePath();
            context.fillStyle = area;
            context.fill();
            context.beginPath();
            context.moveTo(x(0), y(values[0].rate));
            values.slice(1).forEach((item, i) => context.lineTo(x(i + 1), y(item.rate)));
            context.lineJoin = 'round';
            context.lineWidth = 2.25;
            context.strokeStyle = '#3169df';
            context.stroke();
        }

        context.textAlign = 'center';
        const labelStep = Math.max(1, Math.ceil(values.length * 43 / (right - left)));
        values.forEach((item, i) => {
            const isCurrent = i === selectedIndex;
            context.beginPath();
            context.arc(x(i), y(item.rate), isCurrent ? 5 : 3.5, 0, Math.PI * 2);
            context.fillStyle = isCurrent ? '#3169df' : '#fff';
            context.fill();
            context.lineWidth = isCurrent ? 2 : 1.5;
            context.strokeStyle = isCurrent ? '#fff' : '#3169df';
            context.stroke();
            if (i % labelStep === 0) {
                context.fillStyle = '#526584';
                context.fillText('รอบ ' + (i + 1), x(i), bottom + 17, 42);
            }
        });
    }

    canvas.addEventListener('pointermove', event => {
        const bounds = canvas.getBoundingClientRect();
        const ratio = (event.clientX - bounds.left - 38) / Math.max(1, bounds.width - 57);
        const index = Math.min(values.length - 1, Math.max(0, Math.round(ratio * (values.length - 1))));
        if (selectedIndex !== index) {
            setPoint(index);
            plot();
        }
    });
    canvas.addEventListener('pointerleave', () => {
        setPoint(values.length - 1);
        plot();
    });
    setPoint(selectedIndex);
    return {panel, stage, plot};
}

function createFocus(topics, catalog) {
    const panel = dashboardPanel('โฟกัสการฝึก', 'ประเมินเมื่อมีคำตอบอย่างน้อย 10 ข้อต่อหมวด');
    const weak = topics.filter(group => group.status === 'weak').sort((a, b) => a.ratio - b.ratio);
    const strong = topics.filter(group => group.status === 'strong').sort((a, b) => b.ratio - a.ratio);
    const candidates = [
        ...weak.slice(0, 2),
        ...strong.slice(0, weak.length ? 1 : 3)
    ];
    for (const item of candidates) {
        const needsPractice = item.status === 'weak';
        const label = needsPractice ? 'ควรฝึกเพิ่ม' : 'จุดแข็ง';
        const caption = box('', el('span', label, 'dash-insight-label ' + item.status),
            el('strong', item.path.map(id => catalog.get(id)?.label ?? id).slice(-2).join(' → ')),
            el('small', 'ถูก ' + item.correct + ' จาก ' + item.answered + ' ข้อที่ตอบ'));
        panel.append(box('dash-insight ' + item.status, caption,
            box('dash-insight-actions', el('strong', percentage(item.correct, item.answered) + '%', 'dash-insight-score'),
                ...(needsPractice && catalog.get(item.id)?.count
                    ? [button('ซ้อมหมวดนี้', () => setup(item.id), 'btn dash-secondary')] : []))));
    }
    if (!candidates.length) {
        panel.append(el('p', topics.some(item => item.answered >= 10)
            ? 'ผลที่มีข้อมูลเพียงพออยู่ในช่วง 60–79% ของข้อที่ตอบ'
            : 'เมื่อมีคำตอบอย่างน้อย 10 ข้อในหมวดเดียวกัน ระบบจะแสดงจุดแข็งและเรื่องที่ควรฝึกเพิ่ม', 'dash-empty'));
    }
    return panel;
}

function createTopicTable(topics, catalog) {
    const panel = dashboardPanel('ผลรายหมวด', 'จากข้อที่ตอบ · จุดแข็งตั้งแต่ 80% · ควรฝึกเพิ่มเมื่อต่ำกว่า 60%');
    if (!topics.length) {
        panel.append(el('p', 'ทำข้อสอบเพื่อเริ่มเก็บสถิติรายหมวด', 'dash-empty'));
        return panel;
    }
    const table = el('table', undefined, 'dash-table');
    const head = el('thead');
    const headers = el('tr');
    for (const title of ['หมวด', 'ตอบถูก', 'ถูก/ตอบ', 'เว้น', 'สถานะ']) {
        const cell = el('th', title);
        cell.scope = 'col';
        headers.append(cell);
    }
    head.append(headers);
    const body = el('tbody');
    const statuses = {weak: 'ควรฝึกเพิ่ม', strong: 'จุดแข็ง', light: 'ข้อมูลยังน้อย', steady: 'ปานกลาง'};
    for (const topic of [...topics].sort((a, b) => b.answered - a.answered || b.total - a.total)) {
        const labels = topic.path.map(id => catalog.get(id)?.label ?? id);
        const name = el('th', undefined, 'dash-topic-name');
        name.scope = 'row';
        name.append(el('strong', labels.at(-1)));
        if (labels.length > 1) name.append(el('small', labels.slice(0, -1).join(' → ')));
        const score = el('td');
        const rate = topic.answered ? percentage(topic.correct, topic.answered) : null;
        if (rate === null) {
            score.textContent = '—';
        } else {
            const bar = el('progress');
            bar.max = 100;
            bar.value = rate;
            bar.setAttribute('aria-label', 'ตอบถูก ' + rate + '%');
            score.append(box('dash-score', bar, el('span', rate + '%')));
        }
        const status = el('td');
        status.append(el('span', statuses[topic.status], 'dash-status ' + topic.status));
        const row = el('tr');
        row.append(name, score, el('td', topic.correct + '/' + topic.answered),
            el('td', topic.total - topic.answered), status);
        body.append(row);
    }
    table.append(head, body);
    const wrap = box('dash-table-wrap', table);
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', 'ตารางผลรายหมวด');
    panel.append(wrap);
    return panel;
}

function createRecent(rows, catalog) {
    const panel = dashboardPanel('ผลสอบล่าสุด', '', button('ดูประวัติ', () => navigate('history'), 'btn dash-secondary'));
    if (!rows.length) {
        panel.append(el('p', 'ยังไม่มีผลสอบในตัวกรองนี้', 'dash-empty'));
        return panel;
    }

    const list = box('dash-recent-list');
    for (const row of rows.slice(0, 4)) {
        const score = totals(row.stats);
        const label = row.categories.length === 1 ? catalog.get(row.categories[0])?.label ?? row.categories[0]
            : 'สอบรวม ' + row.categories.length + ' หมวด';
        const scoreButton = button(score.total ? percentage(score.correct, score.total) + '%' : 'ไม่มีคะแนน',
            () => act(async () => results(await api('attempts/' + row.id))), 'btn dash-attempt-score');
        scoreButton.setAttribute('aria-label', 'ดูผลสอบ ' + date(row.finished));
        list.append(box('dash-attempt', box('', el('strong', label),
            el('small', date(row.finished) + ' · ' + duration(row.finished - row.started)
                + (row.unscored ? ' · ' + practiceLabel + ' ' + row.unscored + ' ข้อ' : ''))), scoreButton));
    }
    panel.append(list);
    return panel;
}

function dashboard() {
    const catalog = curriculumCatalog();
    const mode = select([['all', 'ทุกรูปแบบ'], ['mixed', 'สอบรวมหลายหมวด'], ['single', 'ซ้อมรายหมวด']]);
    const period = select([['all', 'ทุกช่วงเวลา'], ['7', '7 วันล่าสุด'], ['30', '30 วันล่าสุด'], ['90', '90 วันล่าสุด']]);
    mode.value = filterMode;
    period.value = filterPeriod;
    const handleFilters = event => {
        filterMode = mode.value;
        filterPeriod = period.value;
        const label = event.currentTarget.getAttribute('aria-label');
        dashboard();
        content.querySelector('.dash-toolbar select[aria-label="' + label + '"]')?.focus({preventScroll: true});
    };
    mode.setAttribute('aria-label', 'รูปแบบการสอบ');
    period.setAttribute('aria-label', 'ช่วงเวลา');
    mode.onchange = period.onchange = handleFilters;
    const cutoff = filterPeriod === 'all' ? 0 : Date.now() / 1000 - Number(filterPeriod) * 86400;
    const rows = state.history.filter(row => row.finished >= cutoff
        && (filterMode === 'all' || (filterMode === 'single') === (row.categories.length === 1)));
    const topics = topicResults(rows, catalog);
    const sum = totals(topics);
    const blank = sum.total - sum.answered;
    const percent = value => sum.total ? percentage(value, sum.total) + '%' : '—';
    const filters = [field('ช่วงเวลา', period), field('รูปแบบการสอบ', mode)];
    filters.forEach(filter => filter.classList.add('dash-filter'));
    const header = box('dash-header', box('', el('h1', 'แดชบอร์ด'),
        el('p', 'ติดตามคะแนนและวางแผนซ้อมสอบ', 'muted')),
        box('dash-toolbar', ...filters,
            button('เริ่มซ้อมสอบ', () => navigate('setup'), 'btn primary')));
    const metrics = box('dash-kpis',
        dashboardKpi('◷', 'สอบเสร็จ', rows.length, 'รอบในช่วงที่เลือก', 'blue'),
        dashboardKpi('↗', 'คะแนนรวม', percent(sum.correct), sum.correct + ' ข้อถูก จาก ' + sum.total + ' ข้อที่คิดคะแนน', 'teal'),
        dashboardKpi('▤', 'ตอบแล้ว', sum.answered, 'จาก ' + sum.total + ' ข้อที่คิดคะแนน', 'violet'),
        dashboardKpi('◌', 'ข้อที่เว้นว่าง', percent(blank), 'เว้นว่าง ' + blank + ' ข้อ', 'amber'));
    const trend = createTrend(rows);
    const page = box('dashboard-page', header, metrics,
        box('dash-grid', trend.panel, createFocus(topics, catalog)),
        box('dash-grid', createTopicTable(topics, catalog), createRecent(rows, catalog)),
        box('dash-footer', clearHistoryButton(dashboard)));
    setView('dashboard', page);
    if (trend.stage) {
        trend.plot();
        dashboardChartObserver = new ResizeObserver(trend.plot);
        dashboardChartObserver.observe(trend.stage);
    }
}

function navigate(view) {
    act(async () => {
        state = await api('overview');
        if (view === 'history') history();
        else if (view === 'dashboard') dashboard();
        else if (state.active && currentView === 'exam') openAttempt(state.active);
        else setup();
    });
}

function openCloudStudy() {
    message();
    appNav.hidden = false;
    appAccount.hidden = false;
    signOutControl.disabled = false;
    const loading = box('card', el('p', 'กำลังเปิดคลังข้อสอบ…', 'muted'),
        button('ลองโหลดอีกครั้ง', () => navigate('setup'), 'btn compact'));
    setView('setup', loading);
    navigate('setup');
}

function authPanel(title) {
    const mark = el('span', 'B', 'mark');
    mark.setAttribute('aria-hidden', 'true');
    const brand = box('auth-brand', mark, box('', el('strong', 'BAAC Practice'), el('small', 'พนักงานการเงิน ระดับ 4')));
    return box('auth-panel', brand, el('h1', title));
}

function emailInput(value = '') {
    const email = el('input');
    email.type = 'email';
    email.name = 'email';
    email.autocomplete = 'username';
    email.required = true;
    email.value = value;
    return email;
}

function showSignIn(hint = '', emailValue = '', success = false) {
    state = {catalog: [], history: [], active: null};
    attempt = null;
    position = 0;
    clockOffset = 0;
    filterMode = 'all';
    filterPeriod = 'all';
    appNav.hidden = true;
    appAccount.hidden = true;
    message();
    const panel = authPanel('เข้าสู่ระบบ');
    if (!cloud.configured) {
        const status = el('p', 'ยังไม่ได้กำหนด URL และคีย์สาธารณะของ Supabase จึงเชื่อมต่อเว็บซ้อมสอบไม่ได้', 'auth-error');
        status.setAttribute('role', 'status');
        panel.append(status);
        setView('auth', panel);
        return;
    }

    const form = el('form');
    const email = emailInput(emailValue);
    const password = el('input');
    password.type = 'password';
    password.name = 'password';
    password.autocomplete = 'current-password';
    password.required = true;
    const feedback = el('p', hint, success ? 'auth-success' : 'auth-error');
    feedback.setAttribute('role', success ? 'status' : 'alert');
    const submit = el('button', 'เข้าสู่ระบบ', 'btn primary full');
    submit.type = 'submit';
    const forgot = el('a', 'ลืมรหัสผ่าน', 'auth-link');
    forgot.href = '#forgot-password';
    forgot.addEventListener('click', event => {
        event.preventDefault();
        if (!submit.disabled) showPasswordReset(email.value.trim());
    });
    form.append(field('อีเมล', email), field('รหัสผ่าน', password), feedback, submit);
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (submit.disabled) return;
        feedback.textContent = '';
        submit.disabled = true;
        submit.textContent = 'กำลังเข้าสู่ระบบ…';
        try {
            await cloud.signIn(email.value.trim(), password.value);
            openCloudStudy();
        } catch (error) {
            feedback.className = 'auth-error';
            feedback.setAttribute('role', 'alert');
            feedback.textContent = connectionMessage(error);
        } finally {
            password.value = '';
            submit.disabled = false;
            submit.textContent = 'เข้าสู่ระบบ';
        }
    });
    panel.append(form, box('auth-actions', forgot));
    setView('auth', panel);
    email.focus();
}

function showPasswordReset(emailValue) {
    const panel = authPanel('ขอลิงก์ตั้งรหัสผ่านใหม่');
    const form = el('form');
    const email = emailInput(emailValue);
    const feedback = el('p', '', 'auth-feedback');
    feedback.setAttribute('role', 'status');
    const submit = el('button', 'ส่งลิงก์ตั้งรหัสผ่านใหม่', 'btn primary full');
    submit.type = 'submit';
    const back = button('กลับเข้าสู่ระบบ', () => showSignIn('', email.value.trim()), 'btn');
    form.append(field('อีเมลที่ใช้เข้าสู่ระบบ', email), feedback, submit);
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (submit.disabled) return;
        feedback.textContent = '';
        submit.disabled = true;
        submit.textContent = 'กำลังส่งคำขอ…';
        try {
            await cloud.requestPasswordReset(email.value.trim());
            feedback.className = 'auth-success';
            feedback.textContent = 'หากอีเมลนี้ใช้กับบัญชี BAAC Practice โปรดตรวจกล่องจดหมายและจดหมายขยะเพื่อเปิดลิงก์';
        } catch (error) {
            feedback.className = 'auth-error';
            feedback.textContent = connectionMessage(error);
        } finally {
            submit.disabled = false;
            submit.textContent = 'ส่งลิงก์ตั้งรหัสผ่านใหม่';
        }
    });
    panel.append(form, box('auth-actions', back));
    setView('auth', panel);
    email.focus();
}

async function showPasswordSetup(type) {
    const panel = authPanel(type === 'invite' ? 'ตั้งรหัสผ่านครั้งแรก' : 'ตั้งรหัสผ่านใหม่');
    const feedback = el('p', 'กำลังตรวจสอบลิงก์…', 'auth-feedback');
    feedback.setAttribute('role', 'status');
    const back = button('กลับเข้าสู่ระบบ', () => {
        cloud.finishPasswordSetup();
        showSignIn();
    });
    panel.append(feedback, box('auth-actions', back));
    setView('auth', panel);
    try {
        await cloud.verifyPasswordLink();
    } catch (error) {
        feedback.className = 'auth-error';
        feedback.textContent = connectionMessage(error);
        if (error.name === 'TypeError') {
            panel.append(button('ตรวจลิงก์อีกครั้ง', () => showPasswordSetup(type), 'btn'));
        }
        return;
    }
    if (!panel.isConnected) return;

    const form = el('form');
    const password = el('input');
    const confirmation = el('input');
    password.name = 'password';
    confirmation.name = 'confirmation';
    password.type = confirmation.type = 'password';
    password.autocomplete = confirmation.autocomplete = 'new-password';
    password.required = confirmation.required = true;
    const submit = el('button', 'บันทึกรหัสผ่าน', 'btn primary full');
    submit.type = 'submit';
    feedback.className = 'auth-error';
    feedback.setAttribute('role', 'alert');
    feedback.textContent = '';
    form.append(field('รหัสผ่านใหม่', password), field('พิมพ์รหัสผ่านใหม่อีกครั้ง', confirmation), feedback, submit);
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (submit.disabled) return;
        if (password.value !== confirmation.value) {
            feedback.textContent = 'รหัสผ่านทั้งสองช่องต้องตรงกัน';
            confirmation.focus();
            return;
        }
        feedback.textContent = '';
        password.disabled = confirmation.disabled = submit.disabled = back.disabled = true;
        submit.textContent = 'กำลังบันทึก…';
        try {
            await cloud.setPassword(password.value);
            showSignIn('บันทึกรหัสผ่านแล้ว เข้าสู่ระบบด้วยรหัสผ่านใหม่ได้เลย', '', true);
        } catch (error) {
            feedback.textContent = connectionMessage(error);
        } finally {
            password.value = confirmation.value = '';
            password.disabled = confirmation.disabled = submit.disabled = back.disabled = false;
            submit.textContent = 'บันทึกรหัสผ่าน';
        }
    });
    panel.insertBefore(form, back.parentElement);
    password.focus();
}

document.querySelectorAll('nav button').forEach(node => {
    node.addEventListener('click', () => navigate(node.dataset.view));
});
signOutControl.addEventListener('click', async () => {
    signOutControl.disabled = true;
    const revoked = await cloud.signOut();
    showSignIn(revoked ? '' : 'ออกจากระบบในแท็บนี้แล้ว แต่เซิร์ฟเวอร์ยังไม่ยืนยันการยกเลิกเซสชัน');
});
window.addEventListener('baac-sign-in-required', () => showSignIn('หมดเวลาการลงชื่อเข้าใช้ กรุณาเข้าสู่ระบบอีกครั้ง'));
setInterval(updateTimer, 350);
const passwordLink = cloud.passwordLinkType();
if (passwordLink === 'invite' || passwordLink === 'recovery') showPasswordSetup(passwordLink);
else if (passwordLink === 'invalid' && cloud.configured) showSignIn('ลิงก์ตั้งรหัสผ่านใช้ไม่ได้หรือหมดอายุ กรุณาขอลิงก์ใหม่');
else if (cloud.configured && cloud.hasSession()) openCloudStudy();
else showSignIn();
