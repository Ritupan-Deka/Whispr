import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'vite';
import { chromium } from 'playwright';

const FAKE_DATABASE = `
const snap = (v) => ({ exists: () => v != null, val: () => v });
const db = window.fakeDb = { writes: [], store: {}, listeners: {}, get: async (r) => snap(db.store[r.path]), snap };
const write = async (r, value) => { db.writes.push({ path: r.path, value }); db.store[r.path] = value; };
const key = (r) => r.limit ? r.path + '?' + r.limit : r.path;
export const getDatabase = () => ({});
export const ref = (_, path) => ({ path });
export const query = (r, limit) => ({ path: r.path, limit });
export const limitToLast = (count) => count;
export const push = (r) => ({ path: r.path + '/new', key: 'new' });
export const set = write;
export const update = async (r, value) => { const old = db.store[r.path]; await write(r, value); db.store[r.path] = { ...old, ...value }; };
export const remove = (r) => write(r, null);
export const get = (r) => db.get(r);
export const onValue = (r, cb) => { db.listeners[key(r)] = cb; return () => { delete db.listeners[key(r)]; }; };
export const off = () => {};
export const onDisconnect = () => ({ update: async () => {} });
export const serverTimestamp = () => 1;
`;

const FAKE_AUTH = `
const auth = window.fakeAuth = { emit: null };
const delay = () => new Promise((resolve) => setTimeout(resolve, 50));
const unused = async () => {};
export const getAuth = () => ({});
export class GoogleAuthProvider {}
export const onAuthStateChanged = (_, cb) => { auth.emit = cb; setTimeout(() => cb(null)); };
export const createUserWithEmailAndPassword = async (_, email) => {
    await delay();
    const user = { uid: 'me', email, displayName: null };
    auth.emit(user);
    return { user };
};
export const updateProfile = async (user, profile) => { await delay(); Object.assign(user, profile); };
export const signInAnonymously = unused;
export const signInWithEmailAndPassword = unused;
export const signInWithPopup = unused;
export const signOut = unused;
export const sendPasswordResetEmail = unused;
`;

let server, browser, page;

before(async () => {
    server = await createServer({ logLevel: 'error', server: { port: 3987, host: '127.0.0.1' } });
    await server.listen();
    for (const channel of [undefined, 'msedge', 'chrome']) {
        browser = await chromium.launch({ channel }).catch(() => null);
        if (browser) break;
    }
    assert.ok(browser, 'No browser found. Run: npx playwright install chromium');
    page = await browser.newPage();
    await page.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
    await page.route(/firebase_database\.js/, (route) => route.fulfill({ contentType: 'text/javascript', body: FAKE_DATABASE }));
    await page.route(/firebase_auth\.js/, (route) => route.fulfill({ contentType: 'text/javascript', body: FAKE_AUTH }));
    await page.goto(server.resolvedUrls.local[0]);
    await page.waitForSelector('#auth-modal', { state: 'visible' });
    await page.evaluate(() => {
        window.wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        window.whisprApp.currentUser = { uid: 'me' };
        window.whisprApp.userProfile = { name: 'Me' };
        document.getElementById('app-container').style.display = 'flex';
    });
});

after(async () => {
    await browser?.close();
    await server?.close();
});

test('avatar and image links cannot inject markup', async () => {
    const injected = await page.evaluate(async () => {
        const app = window.whisprApp;
        const evil = 'https://127.0.0.1:1/x" onerror="window.injected=1';
        const contact = { uid: 'e', name: 'E', status: 'Online', avatarUrl: evil };
        app.contactList.setProfile(contact);
        app.contactList.setContacts([contact]);
        app.chatHeader.setContact(contact);
        app.messageStream.setMessages([{ id: 'm', senderUid: 'e', mediaType: 'image', mediaUrl: evil, timestamp: 1 }]);
        return [...document.querySelectorAll('img')].filter((img) => img.hasAttribute('onerror')).length;
    });
    assert.equal(injected, 0);
});

test('file, caption, draft and typing stay with the chat they started in', async () => {
    const result = await page.evaluate(async () => {
        const app = window.whisprApp;
        const { StorageService } = await import('/src/services/storageService.js');
        StorageService.uploadAttachment = async () => { await wait(100); return { url: 'u', fileName: 'a.pdf', fileSize: 1, fileType: 'x' }; };
        const input = document.querySelector('#message-input');
        const type = (text) => { input.value = text; input.dispatchEvent(new Event('input')); };
        fakeDb.writes.length = 0;

        app.selectContact({ uid: 'alice', name: 'Alice' });
        type('caption');
        app.inputArea.setSelectedFile(new File(['x'], 'a.pdf', { type: 'application/pdf' }));
        const sending = app.inputArea.handleSend();
        type('draft for alice');
        app.selectContact({ uid: 'bob', name: 'Bob' });
        const bobInput = input.value;
        await sending;
        app.selectContact({ uid: 'alice', name: 'Alice' });
        const aliceInput = input.value;
        app.showWelcomeView();
        return { bobInput, aliceInput, writes: fakeDb.writes };
    });
    const messages = result.writes.filter((w) => w.path.endsWith('/messages/new'));
    assert.deepEqual(messages.map((w) => [w.path, w.value.message]), [
        ['chats/alice_me/messages/new', 'a.pdf'],
        ['chats/alice_me/messages/new', 'caption']
    ]);
    assert.equal(result.bobInput, '');
    assert.equal(result.aliceInput, 'draft for alice');
    const typing = result.writes.filter((w) => w.path.includes('/typing/'));
    assert.ok(typing.every((w) => w.path === 'chats/alice_me/typing/me'));
    assert.equal(typing.at(-1).value, null);
});

test('late messages from the previous chat are dropped', async () => {
    const shown = await page.evaluate(async () => {
        const app = window.whisprApp;
        app.selectContact({ uid: 'alice', name: 'Alice' });
        const originalGet = fakeDb.get;
        fakeDb.get = async () => { await wait(50); return fakeDb.snap(null); };
        fakeDb.listeners['chats/alice_me/messages?100'](fakeDb.snap({ m: { senderUid: 'alice', message: 'for alice chat', timestamp: 1 } }));
        app.selectContact({ uid: 'bob', name: 'Bob' });
        await wait(100);
        fakeDb.get = originalGet;
        return document.querySelector('#output').textContent;
    });
    assert.ok(!shown.includes('for alice chat'));
});

test('login form is usable and empty after a successful login', async () => {
    const form = await page.evaluate(async () => {
        const modal = window.whisprApp.authModal;
        modal.onLogin = async () => {};
        const password = modal.element.querySelector('#auth-password');
        modal.element.querySelector('#instant-email').value = 'a@b.test';
        password.value = 'placeholder';
        modal.element.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
        await wait(20);
        const button = modal.element.querySelector('.auth-submit-btn');
        return { disabled: button.disabled, label: button.textContent, password: password.value };
    });
    assert.deepEqual(form, { disabled: false, label: 'Sign In', password: '' });
});

test('signing in removes the email from the public profile', async () => {
    const profile = await page.evaluate(async () => {
        const { AuthService } = await import('/src/services/authService.js');
        fakeDb.writes.length = 0;
        AuthService.bindPresence('me', 'Me');
        fakeDb.listeners['.info/connected'](fakeDb.snap(true));
        return fakeDb.writes.find((w) => w.path === 'users/me').value;
    });
    assert.equal(profile.email, null);
    assert.ok('email' in profile);
});

test('sidebar follows new, read and cleared messages without a user change', async () => {
    const steps = await page.evaluate(async () => {
        const app = window.whisprApp;
        const { ChatService } = await import('/src/services/chatService.js');
        app.showWelcomeView();
        ChatService.subscribeToContacts('me', (contacts) => app.contactList.setContacts(contacts));
        const { listeners, snap } = fakeDb;
        const messages = 'chats/alice_me/messages?20';
        const cleared = 'chats/alice_me/clearedAt/me';
        const look = () => [
            document.querySelector('#contacts .contact-snippet').textContent,
            document.querySelector('#contacts .unread-badge')?.textContent ?? null
        ];
        const one = { a: { senderUid: 'alice', message: 'one', timestamp: 1, status: 'sent' } };
        const two = { ...one, b: { senderUid: 'alice', message: 'two', timestamp: 2, status: 'sent' } };
        const seen = [];
        listeners.users(snap({ me: { name: 'Me' }, alice: { name: 'Alice', status: 'Offline' } }));
        listeners[cleared](snap(null));
        listeners[messages](snap(one));
        seen.push(look());
        listeners[messages](snap(two));
        seen.push(look());
        listeners[messages](snap({ a: { ...two.a, status: 'read' }, b: { ...two.b, status: 'read' } }));
        seen.push(look());
        listeners[cleared](snap(5));
        seen.push(look());
        ChatService.clearAllListeners();
        seen.push([messages in listeners, cleared in listeners]);
        return seen;
    });
    assert.deepEqual(steps, [['one', '1'], ['two', '2'], ['two', null], ['Offline', null], [false, false]]);
});

test('sign-up keeps the chosen name and a lost name is repaired', async () => {
    const result = await page.evaluate(async () => {
        const app = window.whisprApp;
        const { AuthService } = await import('/src/services/authService.js');
        const names = () => [fakeDb.store['users/me'].name, app.userProfile.name];
        await fakeAuth.emit(null);
        fakeDb.store = {};
        await AuthService.register('newbie@b.test', 'placeholder', 'Chosen Name');
        await wait(100);
        fakeDb.listeners['.info/connected'](fakeDb.snap(true));
        await wait(20);
        const afterSignUp = names();

        await fakeAuth.emit(null);
        fakeDb.store['users/me'].name = 'newbie';
        await fakeAuth.emit({ uid: 'me', email: 'newbie@b.test', displayName: 'Chosen Name' });
        fakeDb.listeners['.info/connected'](fakeDb.snap(true));
        await wait(20);
        return { afterSignUp, afterReturn: names() };
    });
    assert.deepEqual(result, {
        afterSignUp: ['Chosen Name', 'Chosen Name'],
        afterReturn: ['Chosen Name', 'Chosen Name']
    });
});

test('files over 5 MB are rejected when picked', async () => {
    const result = await page.evaluate(() => {
        const app = window.whisprApp;
        const input = document.querySelector('#media-file-input');
        const pick = (size) => {
            const transfer = new DataTransfer();
            transfer.items.add(new File([new Uint8Array(size)], 'a.pdf', { type: 'application/pdf' }));
            input.files = transfer.files;
            input.dispatchEvent(new Event('change'));
            return app.inputArea.selectedFile?.size ?? null;
        };
        const limit = 5 * 1024 * 1024;
        const atLimit = pick(limit);
        const overLimit = pick(limit + 1);
        return { atLimit, overLimit, cleared: input.files.length === 0, toast: document.querySelector('.toast-error')?.textContent.trim() };
    });
    assert.deepEqual(result, {
        atLimit: 5 * 1024 * 1024,
        overLimit: null,
        cleared: true,
        toast: 'File is too large. The limit is 5 MB.'
    });
});

test('new messages do not pull the reader away from older ones', async () => {
    const result = await page.evaluate(async () => {
        const app = window.whisprApp;
        const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
        const scroller = document.querySelector('#chat-window');
        const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2;
        document.querySelector('#app-container').style.display = 'flex';
        app.messageStream.setCurrentUid('me');
        app.selectContact({ uid: 'alice', name: 'Alice' });
        const messages = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, senderUid: 'alice', message: `line ${i}`, timestamp: i + 1 }));
        app.messageStream.setMessages(messages);
        await settle();
        const opened = atBottom();
        scroller.scrollTop = 100;
        await settle();
        messages.push({ id: 'new', senderUid: 'alice', message: 'new', timestamp: 100 });
        app.messageStream.setMessages([...messages]);
        await settle();
        const reading = scroller.scrollTop;
        messages.push({ id: 'mine', senderUid: 'me', message: 'mine', timestamp: 101 });
        app.messageStream.setMessages([...messages]);
        await settle();
        return { opened, reading, sent: atBottom() };
    });
    assert.deepEqual(result, { opened: true, reading: 100, sent: true });
});

test('database rules reject forged senders', () => {
    const { rules } = JSON.parse(readFileSync(new URL('../database.rules.json', import.meta.url)));
    const rule = rules.chats.$chatId.messages.$messageId['.write'].replaceAll('.contains(', '.includes(');
    const node = (value) => ({ exists: () => value != null, val: () => value ?? null, child: (key) => node(value?.[key]) });
    const allowed = (before, next, uid = 'me') =>
        new Function('auth', '$chatId', 'data', 'newData', `return ${rule}`)({ uid }, 'alice_me', node(before), node(next));
    const mine = { senderUid: 'me' };
    const theirs = { senderUid: 'alice' };
    assert.equal(allowed(null, mine), true);
    assert.equal(allowed(mine, mine), true);
    assert.equal(allowed(mine, null), true);
    assert.equal(allowed(null, theirs), false);
    assert.equal(allowed(mine, theirs), false);
    assert.equal(allowed(theirs, null), false);
    assert.equal(allowed(null, { senderUid: 'eve' }, 'eve'), false);
});
