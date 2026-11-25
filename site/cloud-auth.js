'use strict';

(() => {
    const config = window.BAAC_CONFIG ?? {};
    const origin = projectOrigin(config.supabaseUrl);
    const publicKey = config.supabaseAnonKey;
    const configured = Boolean(origin && /^sb_publishable_[a-z0-9_-]+$/i.test(publicKey));
    const storageKey = 'baac-session:' + origin;
    let session = configured ? readSession() : null;
    let passwordLink = readPasswordCallback();
    let sessionVersion = 0;
    let pendingRefresh;

    class SignInRequired extends Error {
        constructor() {
            super('กรุณาลงชื่อเข้าใช้เพื่อทำต่อ');
            this.name = 'SignInRequired';
        }
    }

    function projectOrigin(value) {
        try {
            const url = new URL(value);
            if (url.protocol === 'https:' && /^[a-z0-9-]+\.supabase\.co$/i.test(url.host)
                && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) {
                return url.origin;
            }
        } catch {
            // The sign-in screen reports missing or invalid configuration.
        }
        return null;
    }

    function readPasswordCallback() {
        const url = new URL(window.location.href);
        const fragment = new URLSearchParams(url.hash.slice(1));
        const callbackFields = ['access_token', 'refresh_token', 'token_type', 'expires_in', 'expires_at',
            'code', 'error', 'error_code', 'error_description'];
        if (!callbackFields.some(key => fragment.has(key) || url.searchParams.has(key))) return null;
        for (const key of [...callbackFields, 'type']) url.searchParams.delete(key);
        window.history.replaceState(window.history.state, '', url.pathname + url.search);
        const type = fragment.get('type');
        const accessToken = fragment.get('access_token');
        if (configured && ['invite', 'recovery'].includes(type)
            && /^[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+$/i.test(accessToken ?? '')
            && !fragment.has('error') && !fragment.has('error_code')) {
            return {type, accessToken, verified: false};
        }
        return {type: 'invalid'};
    }

    function validSession(value) {
        return value && typeof value.accessToken === 'string' && value.accessToken.length
            && typeof value.refreshToken === 'string' && value.refreshToken.length && Number.isFinite(value.expiresAt);
    }

    function readSession() {
        try {
            const value = JSON.parse(window.sessionStorage.getItem(storageKey));
            return validSession(value) ? value : null;
        } catch {
            return null;
        }
    }

    function storeSession(value) {
        session = value;
        try {
            if (value) window.sessionStorage.setItem(storageKey, JSON.stringify(value));
            else window.sessionStorage.removeItem(storageKey);
        } catch {
            // Restricted browser storage still allows an in-memory session.
        }
    }

    function endSession(notify = false) {
        sessionVersion++;
        pendingRefresh = undefined;
        storeSession(null);
        if (notify) window.dispatchEvent(new CustomEvent('baac-sign-in-required'));
    }

    async function send(method, path, body, token) {
        if (!configured) throw new Error('เว็บไซต์ยังไม่ได้ตั้งค่าการเชื่อมต่อ');
        const headers = {'Content-Type': 'application/json', apikey: publicKey};
        if (token) headers.Authorization = 'Bearer ' + token;
        const response = await fetch(origin + path, {
            method,
            headers,
            body: JSON.stringify(body),
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
        });
        let result = null;
        if (response.status !== 204) {
            try {
                result = await response.json();
            } catch {
                if (response.ok) throw new Error('เว็บไซต์ได้รับข้อมูลที่อ่านไม่ได้จากเซิร์ฟเวอร์');
            }
        }
        return {status: response.status, ok: response.ok, result};
    }

    function post(path, body, token) {
        return send('POST', path, body, token);
    }

    async function requestPasswordReset(email) {
        const redirect = new URL('./', window.location.href);
        await post('/auth/v1/recover?redirect_to=' + encodeURIComponent(redirect.href), {email});
    }

    async function verifyPasswordLink() {
        const link = passwordLink;
        if (!link?.accessToken) throw new Error('ลิงก์ตั้งรหัสผ่านใช้ไม่ได้หรือหมดอายุ');
        const response = await post('/functions/v1/baac-api', {path: 'auth/check', method: 'GET', body: {}}, link.accessToken);
        if (!response.ok || response.result?.ok !== true || passwordLink !== link) {
            throw new Error('ตรวจสอบลิงก์ตั้งรหัสผ่านไม่ได้ กรุณากลับเข้าสู่ระบบหรือลองขอลิงก์ใหม่');
        }
        link.verified = true;
    }

    async function setPassword(password) {
        const link = passwordLink;
        if (!link?.verified) throw new Error('กรุณายืนยันลิงก์ตั้งรหัสผ่านก่อน');
        const response = await send('PUT', '/auth/v1/user', {password}, link.accessToken);
        if (!response.ok) {
            if ([401, 403].includes(response.status)) throw new Error('ลิงก์หมดอายุ กรุณาขอลิงก์ใหม่');
            if (response.result?.code === 'same_password') throw new Error('กรุณาเลือกรหัสผ่านที่ต่างจากรหัสเดิม');
            if (response.result?.code === 'weak_password') throw new Error('รหัสผ่านไม่ผ่านข้อกำหนด กรุณาตั้งรหัสผ่านที่ยาวและเดายากขึ้น');
            throw new Error('ตั้งรหัสผ่านไม่ได้ กรุณาตรวจรหัสผ่านหรือขอลิงก์ใหม่');
        }
        finishPasswordSetup();
        // The callback session is separate from a regular password sign-in.
        void post('/auth/v1/logout?scope=local', {}, link.accessToken).catch(() => {});
    }

    function finishPasswordSetup() {
        passwordLink = null;
        endSession();
    }

    async function issueSession(grant, payload) {
        const response = await post('/auth/v1/token?grant_type=' + grant, payload);
        if (!response.ok) {
            const hint = response.status === 429 ? 'มีการลองหลายครั้ง กรุณารอสักครู่แล้วลองใหม่'
                : response.status < 500 ? 'ตรวจสอบอีเมลและรหัสผ่าน แล้วลองอีกครั้ง'
                    : 'เชื่อมต่อระบบลงชื่อเข้าใช้ไม่ได้ กรุณาลองอีกครั้ง';
            throw Object.assign(new Error(hint), {status: response.status});
        }
        const {access_token, refresh_token, expires_at, expires_in} = response.result ?? {};
        const expiresAt = typeof expires_at === 'number' ? expires_at * 1000 : Date.now() + Number(expires_in) * 1000;
        const value = {accessToken: access_token, refreshToken: refresh_token, expiresAt};
        if (!validSession(value)) throw new Error('เว็บไซต์ได้รับข้อมูลการลงชื่อเข้าใช้ที่ไม่สมบูรณ์');
        return value;
    }

    async function signIn(email, password) {
        const value = await issueSession('password', {email, password});
        sessionVersion++;
        storeSession(value);
    }

    function tokenForRequest(rejectedToken) {
        if (!session) throw new SignInRequired();
        if (session.expiresAt > Date.now() + 60_000 && session.accessToken !== rejectedToken) {
            return session.accessToken;
        }
        if (!pendingRefresh) {
            const version = sessionVersion;
            pendingRefresh = issueSession('refresh_token', {refresh_token: session.refreshToken})
                .then(value => {
                    if (version !== sessionVersion) throw new SignInRequired();
                    storeSession(value);
                    return value.accessToken;
                })
                .catch(error => {
                    if (version === sessionVersion && [400, 401, 403, 422].includes(error.status)) {
                        endSession(true);
                        throw new SignInRequired();
                    }
                    if (error.name === 'SignInRequired') throw error;
                    throw new Error('ต่ออายุการลงชื่อเข้าใช้ไม่ได้ กรุณาลองอีกครั้ง');
                })
                .finally(() => {
                    if (version === sessionVersion) pendingRefresh = undefined;
                });
        }
        return pendingRefresh;
    }

    async function request(path, body) {
        const version = sessionVersion;
        const payload = {path, method: body === undefined ? 'GET' : 'POST', body: body ?? {}};
        const token = await tokenForRequest();
        let response = await post('/functions/v1/baac-api', payload, token);
        if (version !== sessionVersion) throw new SignInRequired();
        if (response.status === 401) {
            const fresh = await tokenForRequest(token);
            response = await post('/functions/v1/baac-api', payload, fresh);
        }
        if (version !== sessionVersion) throw new SignInRequired();
        if (response.status === 401) {
            endSession(true);
            throw new SignInRequired();
        }
        if (!response.ok) {
            throw new Error(typeof response.result?.error === 'string' ? response.result.error
                : response.status === 403 ? 'บัญชีนี้ยังไม่มีสิทธิ์ใช้งานเว็บซ้อมสอบ'
                    : 'เชื่อมต่อเว็บซ้อมสอบไม่ได้ กรุณาลองอีกครั้ง');
        }
        return response.result;
    }

    async function signOut() {
        try {
            if (!session) return true;
            const token = await tokenForRequest();
            const response = await post('/auth/v1/logout?scope=local', {}, token);
            return response.ok;
        } catch (error) {
            return error.name === 'SignInRequired';
        } finally {
            endSession();
        }
    }

    function figureUrl(figure) {
        if (typeof figure?.url !== 'string' || !origin) return null;
        try {
            const url = new URL(figure.url, origin);
            if (url.origin === origin && !url.username && !url.password
                && /^\/storage\/v1\/(?:object|render\/image)\/sign\//.test(url.pathname)) {
                return url.href;
            }
        } catch {
            // An invalid or expired figure is represented by its source caption.
        }
        return null;
    }

    window.BaacCloud = Object.freeze({
        configured, hasSession: () => Boolean(session), signIn, signOut, request, figureUrl,
        passwordLinkType: () => passwordLink?.type, requestPasswordReset, verifyPasswordLink, setPassword, finishPasswordSetup,
    });
})();
