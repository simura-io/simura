const fs = require('fs');
const path = require('path');

/**
 * Small, dependency-free JSON document store. Writes use a same-directory
 * temporary file and a rename so a process crash cannot leave a partial file.
 */
class JsonStore {
    constructor(file, defaults = {}) {
        this.file = path.resolve(file);
        this.defaults = defaults;
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
    }

    load() {
        try {
            const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            return value && typeof value === 'object' ? value : structuredClone(this.defaults);
        } catch (error) {
            if (error.code === 'ENOENT') {
                const backup = `${this.file}.backup`;
                if (fs.existsSync(backup)) {
                    fs.renameSync(backup, this.file);
                    return this.load();
                }
                return structuredClone(this.defaults);
            }
            if (error.name !== 'SyntaxError') throw error;
            const quarantine = `${this.file}.corrupt-${Date.now()}`;
            try { fs.renameSync(this.file, quarantine); } catch {}
            return structuredClone(this.defaults);
        }
    }

    save(value) {
        const temporary = `${this.file}.${process.pid}.${Date.now()}.tmp`;
        const data = JSON.stringify(value, null, 2);
        const descriptor = fs.openSync(temporary, 'w', 0o600);
        try {
            fs.writeFileSync(descriptor, data, 'utf8');
            fs.fsyncSync(descriptor);
        } finally {
            fs.closeSync(descriptor);
        }
        try {
            fs.renameSync(temporary, this.file);
        } catch (error) {
            // Windows does not replace an existing file with renameSync.
            if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
            const backup = `${this.file}.backup`;
            fs.rmSync(backup, { force: true });
            fs.renameSync(this.file, backup);
            try {
                fs.renameSync(temporary, this.file);
                fs.rmSync(backup, { force: true });
            } catch (replacementError) {
                if (!fs.existsSync(this.file) && fs.existsSync(backup)) fs.renameSync(backup, this.file);
                throw replacementError;
            }
        }
    }
}

module.exports = { JsonStore };
