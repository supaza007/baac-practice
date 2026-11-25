import { copyFile, mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const files = ['.nojekyll', 'index.html', 'style.css', 'app.js', 'cloud-auth.js', 'config.js'];
const url = process.env.SUPABASE_URL?.trim().replace(/\/$/, '');
const key = process.env.SUPABASE_PUBLISHABLE_KEY?.trim();
if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(url ?? '') ||
    !/^sb_publishable_[a-zA-Z0-9_-]+$/.test(key ?? '')) {
    throw new Error('Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY for the BAAC cloud project.');
}
const source = path.join(root, 'site');
const target = path.join(root, 'dist');
await mkdir(target, { recursive: true });
const extra = (await readdir(target)).filter(name => !files.includes(name));
if (extra.length) throw new Error('Unexpected files in dist. Prepare an empty output folder.');
for (const name of files) {
    const from = path.join(source, name);
    if (!(await stat(from)).isFile()) throw new Error('Missing web file: ' + name);
    if (name !== 'config.js') await copyFile(from, path.join(target, name));
}
const config = JSON.stringify({supabaseUrl: url, supabaseAnonKey: key}, null, 2);
await writeFile(path.join(target, 'config.js'), 'window.BAAC_CONFIG = Object.freeze(' + config + ');\n');
console.log('Prepared ' + files.length + ' public web files.');
