const notice = document.getElementById('notice');
const setup = document.getElementById('setup');
const login = document.getElementById('login');

async function request(path, options = {}) {
    const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...options });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(body.error || 'Request failed'), { status: response.status });
    return body;
}

async function initialize() {
    try {
        await request('/auth/me');
        window.location.replace('/console.html#simulations');
    } catch (error) {
        if (error.status !== 401) throw error;
        const status = await request('/auth/setup-status');
        setup.hidden = !status.setupRequired;
        login.hidden = status.setupRequired;
        if (status.setupRequired && !status.setupConfigured)
            notice.textContent = 'Set SETUP_TOKEN in your local configuration, then restart SimuRa.';
    }
}

for (const [formId, route] of [['setupForm', '/auth/setup'], ['loginForm', '/auth/login']]) {
    document.getElementById(formId).addEventListener('submit', async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const values = new FormData(form);
        const button = form.querySelector('button[type="submit"]');
        const headers = { 'content-type': 'application/json' };
        if (values.has('setupToken')) headers['x-setup-token'] = values.get('setupToken');
        button.disabled = true;
        notice.textContent = '';
        try {
            await request(route, { method: 'POST', headers, body: JSON.stringify({
                email: values.get('email').trim().toLowerCase(),
                password: values.get('password')
            }) });
            window.location.replace('/console.html#simulations');
        } catch (error) {
            notice.textContent = error.message;
        } finally {
            button.disabled = false;
        }
    });
}

initialize().catch((error) => { notice.textContent = error.message; });
