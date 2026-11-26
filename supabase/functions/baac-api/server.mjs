import {importBackup} from './backup.mjs';
import {
    ApiError, FIGURE_FILE, UUID, buildOverview, examPlan, integer, object, publicAttempt, references, sampleQuestions,
} from './exam.mjs';

const BUCKET = 'question-figures';
const MAX_BODY = 32_000_000;
const FIGURE_FIELDS = ['question_images', 'option_images', 'answer_images'];

async function envelope(request) {
    if (!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') ?? '')
        || Number(request.headers.get('Content-Length')) > MAX_BODY) {
        throw new ApiError('ขนาดหรือรูปแบบข้อมูลไม่ถูกต้อง');
    }
    const reader = request.body?.getReader();
    if (!reader) throw new ApiError('รูปแบบข้อมูลไม่ถูกต้อง');
    const decoder = new TextDecoder('utf-8', {fatal: true});
    let text = '';
    let size = 0;
    try {
        while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > MAX_BODY) {
                await reader.cancel();
                throw new ApiError('ขนาดหรือรูปแบบข้อมูลไม่ถูกต้อง');
            }
            text += decoder.decode(chunk.value, {stream: true});
        }
        const data = JSON.parse(text + decoder.decode());
        if (!object(data) || typeof data.path !== 'string' || data.path.length > 110
            || !['GET', 'POST'].includes(data.method) || !object(data.body ?? {})) {
            throw new ApiError('รูปแบบข้อมูลไม่ถูกต้อง');
        }
        return {...data, body: data.body ?? {}};
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError('ข้อมูลไม่อยู่ในรูปแบบที่รองรับ');
    } finally {
        reader.releaseLock();
    }
}

function supabase({projectUrl, serviceKey, fetcher}) {
    async function call(path, data, token = serviceKey) {
        const headers = new Headers({apikey: serviceKey, Authorization: 'Bearer ' + token});
        const options = {headers, signal: AbortSignal.timeout(20000), redirect: 'error'};
        if (data !== undefined) {
            headers.set('Content-Type', 'application/json');
            options.method = 'POST';
            options.body = JSON.stringify(data);
        }
        const response = await fetcher(projectUrl + path, options);
        if (path === '/auth/v1/user' && [400, 401, 403, 404].includes(response.status)) {
            throw new ApiError('กรุณาเข้าสู่ระบบอีกครั้ง', 401);
        }
        const result = await response.json();
        if (!response.ok) {
            if (path === '/rest/v1/rpc/baac_session' && result.code === 'P0001') {
                throw new ApiError(result.message);
            }
            throw new Error('Supabase request failed: ' + path.split('?')[0] + ' [' + response.status + ']');
        }
        return result;
    }

    async function records(table, select, order, filter = {}) {
        const rows = [];
        while (true) {
            const query = new URLSearchParams({select, order, offset: String(rows.length), limit: '500', ...filter});
            const page = await call('/rest/v1/' + table + '?' + query);
            if (!page.length) return rows;
            rows.push(...page);
        }
    }

    return {
        user: token => call('/auth/v1/user', undefined, token),
        bank: () => records('baac_questions', 'data,enabled', 'id.asc'),
        held: () => records('baac_questions', 'data', 'id.asc', {enabled: 'eq.false', 'data->>image_only': 'eq.true'}),
        curriculum: async () => (await records('baac_curriculum', 'data', 'sort_order.asc,id.asc')).map(row => row.data),
        contexts: () => records('baac_question_contexts', 'id,text', 'id.asc'),
        session: (owner, action, data = {}, attempt = null) => call('/rest/v1/rpc/baac_session', {
            p_owner: owner, p_action: action, p_attempt: attempt, p_data: data,
        }),
        overview: owner => call('/rest/v1/rpc/baac_overview', {p_owner: owner}),
        deleteAttempt: (owner, attempt) => call('/rest/v1/rpc/baac_delete_attempt', {
            p_owner: owner, p_attempt: attempt,
        }),
        sign: async (paths, expiresIn) => {
            const results = await call('/storage/v1/object/sign/' + BUCKET, {paths, expiresIn});
            return results.flatMap(({path, signedURL}) => (
                typeof signedURL === 'string' && paths.includes(path)
                && signedURL.startsWith('/object/sign/' + BUCKET + '/' + path + '?')
                    ? [[path, projectUrl + '/storage/v1' + signedURL]] : []
            ));
        },
    };
}

async function withFigureUrls(db, questions, expiresIn) {
    const figures = questions.flatMap(question => FIGURE_FIELDS.flatMap(field => question[field] ?? []));
    const files = [...new Set(figures.filter(figure => figure && FIGURE_FILE.test(figure.file)).map(figure => figure.file))];
    const urls = new Map();
    const pages = [];
    for (let at = 0; at < files.length; at += 100) {
        pages.push(db.sign(files.slice(at, at + 100), expiresIn));
    }
    for (const batch of await Promise.all(pages)) {
        for (const [file, url] of batch) urls.set(file, url);
    }
    for (const figure of figures) {
        if (figure && urls.has(figure.file)) figure.url = urls.get(figure.file);
    }
    return questions;
}

async function present(db, attempt, now) {
    const result = publicAttempt(attempt);
    const expiry = attempt.finished === null ? Math.max(1800, attempt.deadline - now + 300) : 1800;
    await withFigureUrls(db, result.questions, expiry);
    return {...result, now};
}

async function route(db, owner, {method, path, body}) {
    if (method === 'GET' && path === 'auth/check') return {ok: true};
    if (method === 'GET' && path === 'overview') {
        const [{value, now}, bank, curriculum] = await Promise.all([
            db.overview(owner), db.bank(), db.curriculum(),
        ]);
        const active = value.active ? await present(db, value.active, now) : null;
        return {...buildOverview(bank, curriculum), history: value.history, active, now};
    }
    if (method === 'GET' && path === 'questions/held-images') {
        const held = (await db.held()).map(({data}) => references(data))
            .sort((a, b) => a.page - b.page || a.number - b.number);
        return await withFigureUrls(db, held, 1800);
    }
    if (path === 'backup') {
        if (method === 'GET') return (await db.session(owner, 'backup')).value;
        const prepared = importBackup(body, Math.floor(Date.now() / 1000), await db.curriculum());
        return (await db.session(owner, 'import', prepared)).value;
    }
    if (method === 'POST' && path === 'history/delete') {
        if (typeof body.id !== 'string' || !UUID.test(body.id)) {
            throw new ApiError('หมายเลขรอบสอบไม่ถูกต้อง');
        }
        return await db.deleteAttempt(owner, body.id);
    }
    if (method === 'POST' && path === 'history/clear-preview') {
        return (await db.session(owner, 'clear-preview')).value;
    }
    if (method === 'POST' && path === 'history/clear') {
        if (body.phrase !== 'ล้างประวัติ' || typeof body.token !== 'string') {
            throw new ApiError('พิมพ์คำว่า ล้างประวัติ เพื่อยืนยัน');
        }
        if (!UUID.test(body.token)) throw new ApiError('กรุณาเปิดหน้าต่างยืนยันอีกครั้ง');
        return (await db.session(owner, 'clear', {token: body.token})).value;
    }
    if (method === 'POST' && ['attempts/plan', 'attempts'].includes(path)) {
        if (path === 'attempts' && !integer(body.minutes, 1, 360)) {
            throw new ApiError('ตรวจเวลาสอบอีกครั้ง');
        }
        const [bank, curriculum] = await Promise.all([db.bank(), db.curriculum()]);
        const {plan, pools} = examPlan(bank, curriculum, body);
        if (path === 'attempts/plan') return plan;
        const contexts = new Map((await db.contexts()).map(row => [row.id, row.text]));
        const questions = sampleQuestions(plan, pools, curriculum, contexts);
        const {value, now} = await db.session(owner, 'start', {categories: [...pools.keys()], minutes: body.minutes, questions});
        return await present(db, value, now);
    }

    const [resource, id, action, extra] = path.split('/');
    if (resource !== 'attempts' || !id || !UUID.test(id) || extra !== undefined) {
        throw new ApiError('ไม่พบหน้าที่ต้องการ', 404);
    }
    if (method === 'GET' && action === undefined) {
        const {value, now} = await db.session(owner, 'get', {}, id);
        return await present(db, value, now);
    }
    if (method === 'POST' && ['answer', 'flag', 'finish'].includes(action)) {
        const input = {};
        if (action !== 'finish') {
            if (!integer(body.position, 0, 499)) throw new ApiError('หมายเลขข้อไม่ถูกต้อง');
            if (action === 'answer' && body.value !== null && !integer(body.value, 0, 4)) {
                throw new ApiError('ตัวเลือกไม่ถูกต้อง');
            }
            if (action === 'flag' && typeof body.value !== 'boolean') throw new ApiError('สถานะธงไม่ถูกต้อง');
            input.position = body.position;
            input.value = body.value;
        }
        const {value, now} = await db.session(owner, action, input, id);
        return await present(db, value, now);
    }
    throw new ApiError('ไม่พบหน้าที่ต้องการ', 404);
}

export function createHandler({projectUrl = '', serviceKey = '', ownerId = '', webOrigins = '', fetcher = fetch}) {
    const db = supabase({projectUrl: projectUrl.replace(/\/$/, ''), serviceKey, fetcher});
    const allowedOrigins = webOrigins.split(',').map(origin => origin.trim()).filter(Boolean);
    return async request => {
        const headers = new Headers({
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            Vary: 'Origin',
        });
        const origin = request.headers.get('Origin');
        const respond = (data, status = 200) => {
            headers.set('Content-Type', 'application/json; charset=utf-8');
            return new Response(JSON.stringify(data), {status, headers});
        };
        if (origin) {
            if (allowedOrigins.length && !allowedOrigins.includes(origin)) {
                return respond({error: 'เว็บไซต์นี้ไม่ได้รับอนุญาต'}, 403);
            }
            headers.set('Access-Control-Allow-Origin', origin);
        }
        if (request.method === 'OPTIONS') return new Response(null, {status: 204, headers});
        try {
            if (request.method !== 'POST') throw new ApiError('ไม่พบหน้าที่ต้องการ', 405);
            if (!projectUrl || !serviceKey || !UUID.test(ownerId)) {
                throw new ApiError('ยังตั้งค่าระบบคลาวด์ไม่ครบ', 503);
            }
            const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i
                .exec(request.headers.get('Authorization') ?? '')?.[1];
            if (!token) throw new ApiError('กรุณาเข้าสู่ระบบอีกครั้ง', 401);
            const user = await db.user(token);
            if (user?.id !== ownerId) throw new ApiError('บัญชีนี้ไม่ได้รับอนุญาต', 403);
            return respond(await route(db, ownerId, await envelope(request)));
        } catch (error) {
            if (error instanceof ApiError) return respond({error: error.message}, error.status);
            console.error('BAAC API:', error instanceof Error ? error.message : 'unknown error');
            return respond({error: 'เปิดหรือบันทึกข้อมูลบนคลาวด์ไม่ได้ กรุณาลองอีกครั้ง'}, 500);
        }
    };
}
