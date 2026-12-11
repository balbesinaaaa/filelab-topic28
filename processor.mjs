import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import MarkdownIt from 'markdown-it';

// Входной ZIP и выходной JSON.
const inputZip = process.argv[2] || 'docs.zip';
const outputFile = process.argv[3] || 'links.json';

// Markdown-парсер.
const md = new MarkdownIt({
    html: false,
    linkify: true,
    typographer: false
});

// --------------------------------------------------
// Подсчёт переводов строки внутри inline-конструкций
// --------------------------------------------------
// markdown-it не создаёт softbreak там, где перевод строки
// находится внутри code span, alt-текста картинки или адреса
// и заголовка ссылки. Чтобы номера строк не сдвигались,
// оборачиваем эти правила и сохраняем в токене число
// поглощённых переводов строки (token.meta.newlines).

function countNewlines(text) {
    let count = 0;

    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\n') {
            count++;
        }
    }

    return count;
}

function tokenNewlines(token) {
    if (token.type === 'softbreak' || token.type === 'hardbreak') {
        return 1;
    }

    return token.meta?.newlines ?? 0;
}

function wrapInlineRule(name, afterRule) {
    const entry = md.inline.ruler.__rules__.find(
        rule => rule.name === name
    );

    if (!entry) {
        return;
    }

    const original = entry.fn;

    md.inline.ruler.at(name, (state, silent) => {
        const start = state.pos;
        const before = state.tokens.length;
        const matched = original(state, silent);

        if (matched && !silent) {
            afterRule(state, start, before);
        }

        return matched;
    });
}

// `код` и ![alt](src): весь перевод строки принадлежит самому токену.
for (const [ruleName, tokenType] of [
    ['backticks', 'code_inline'],
    ['image', 'image']
]) {
    wrapInlineRule(ruleName, (state, start) => {
        const token = state.tokens[state.tokens.length - 1];

        if (token && token.type === tokenType) {
            token.meta = {
                ...token.meta,
                newlines: countNewlines(
                    state.src.slice(start, state.pos)
                )
            };
        }
    });
}

// [текст](адрес "заголовок"): переводы строки в тексте ссылки
// уже учтены вложенными токенами, а те, что в адресе, заголовке
// или справочной метке, записываем в link_close.
wrapInlineRule('link', (state, start, before) => {
    const close = state.tokens[state.tokens.length - 1];

    if (!close || close.type !== 'link_close') {
        return;
    }

    const total = countNewlines(state.src.slice(start, state.pos));

    let inner = 0;

    for (let i = before; i < state.tokens.length - 1; i++) {
        inner += tokenNewlines(state.tokens[i]);
    }

    close.meta = {
        ...close.meta,
        newlines: Math.max(0, total - inner)
    };
});

// Данные проекта.
const files = new Map();
const anchors = new Map();
const observations = [];
const errors = [];
const graph = new Map();

// Ограничения безопасности ZIP.
const MAX_ARCHIVE_ENTRIES = 1000;
const MAX_MARKDOWN_FILES = 500;
const MAX_FILE_SIZE = 5 * 1024 * 1024;
const MAX_TOTAL_SIZE = 20 * 1024 * 1024;

// Добавление ошибки.
function addError(observation, code, message) {
    observation.status = 'error';
    observation.error = code;

    errors.push({
        file: observation.file,
        line: observation.line,
        code,
        message
    });
}

// Проверка и нормализация пути внутри ZIP.
function normalizeArchivePath(name) {
    if (
        !name ||
        name.startsWith('/') ||
        name.includes('\\') ||
        /^[a-zA-Z]:/.test(name)
    ) {
        throw new Error(`Недопустимый путь в архиве: ${name}`);
    }

    const parts = name.split('/');

    if (parts.includes('..')) {
        throw new Error(`Выход за пределы архива: ${name}`);
    }

    const normalized = path.posix.normalize(name);

    if (
        normalized === '..' ||
        normalized.startsWith('../') ||
        normalized === '.' ||
        path.posix.isAbsolute(normalized)
    ) {
        throw new Error(`Недопустимый путь в архиве: ${name}`);
    }

    return normalized;
}

// Проверка типа записи ZIP.
function validateEntryType(entry) {
    const header = entry.header;
    const hostSystem = header.made >>> 8;

    // Проверяем Unix-атрибуты для Unix-архивов.
    if (hostSystem !== 3) {
        return;
    }

    const fileType = (header.attr >>> 16) & 0o170000;

    // Тип записи не указан.
    if (fileType === 0) {
        return;
    }

    // Разрешаем только обычные файлы и каталоги.
    if (
        fileType !== 0o100000 &&
        fileType !== 0o040000
    ) {
        throw new Error(
            `Недопустимый тип записи ZIP: ${entry.entryName}`
        );
    }

    // Проверяем соответствие типа записи её признаку.
    if (
        (entry.isDirectory && fileType !== 0o040000) ||
        (!entry.isDirectory && fileType !== 0o100000)
    ) {
        throw new Error(
            `Несоответствие типа записи ZIP: ${entry.entryName}`
        );
    }
}

// Строгое декодирование UTF-8.
function decodeUtf8(buffer, fileName) {
    try {
        return new TextDecoder('utf-8', {
            fatal: true
        }).decode(buffer);
    } catch {
        throw new Error(
            `Файл ${fileName} содержит некорректный UTF-8`
        );
    }
}

// Чтение ZIP-архива.
function readArchive() {
    if (!fs.existsSync(inputZip)) {
        throw new Error(`Архив не найден: ${inputZip}`);
    }

    const zip = new AdmZip(inputZip);
    const entries = zip.getEntries();

    if (entries.length > MAX_ARCHIVE_ENTRIES) {
        throw new Error(
            `Слишком много записей в ZIP: ${entries.length}`
        );
    }

    let totalSize = 0;

    for (const entry of entries) {
        const fileName = normalizeArchivePath(entry.entryName);

        validateEntryType(entry);

        if (entry.isDirectory) {
            continue;
        }

        if (!fileName.toLowerCase().endsWith('.md')) {
            continue;
        }

        if (files.size >= MAX_MARKDOWN_FILES) {
            throw new Error(
                `Превышено максимальное количество Markdown-файлов: ${MAX_MARKDOWN_FILES}`
            );
        }

        if (files.has(fileName)) {
            throw new Error(`Повтор файла: ${fileName}`);
        }

        const declaredSize = entry.header.size;

        if (
            !Number.isSafeInteger(declaredSize) ||
            declaredSize < 0 ||
            declaredSize > MAX_FILE_SIZE
        ) {
            throw new Error(
                `Недопустимый размер файла ${fileName}: ${declaredSize}`
            );
        }

        totalSize += declaredSize;

        if (totalSize > MAX_TOTAL_SIZE) {
            throw new Error(
                `Превышен общий размер Markdown-файлов: ${MAX_TOTAL_SIZE} байт`
            );
        }

        const data = entry.getData();

        if (
            data.length > MAX_FILE_SIZE ||
            data.length !== declaredSize
        ) {
            throw new Error(
                `Несоответствие размера файла: ${fileName}`
            );
        }

        const content = decodeUtf8(data, fileName);

        files.set(fileName, content);
    }

    if (files.size === 0) {
        throw new Error('В архиве нет Markdown-файлов');
    }
}

// Разделение текста на строки.
function getLines(content) {
    return content.split(/\r\n|\n|\r/);
}

// Проверка границ блока кода.
function updateCodeBlock(line, state) {
    const match = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);

    if (!match) {
        return state;
    }

    const fence = match[1];
    const character = fence[0];

    if (!state.inside) {
        state.inside = true;
        state.character = character;
        state.length = fence.length;
        return state;
    }

    const isClosing =
        character === state.character &&
        fence.length >= state.length &&
        match[2].trim() === '';

    if (isClosing) {
        state.inside = false;
        state.character = null;
        state.length = 0;
    }

    return state;
}

// Удаление содержимого встроенного кода перед поиском якорей.
function removeInlineCode(line) {
    return line.replace(/(`+)(.*?)\1/g, '');
}

// Первый проход: сбор якорей.
function collectAnchors() {
    for (const [fileName, content] of files) {
        const fileAnchors = new Map();
        const lines = getLines(content);

        const codeState = {
            inside: false,
            character: null,
            length: 0
        };

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];

            if (/^\s{0,3}(`{3,}|~{3,})/.test(line)) {
                updateCodeBlock(line, codeState);
                continue;
            }

            if (codeState.inside) {
                continue;
            }

            const searchableLine = removeInlineCode(line);
            const pattern = /\{#([^}\s]+)\}/g;

            let match;

            while ((match = pattern.exec(searchableLine)) !== null) {
                const id = match[1];

                const observation = {
                    type: 'anchor',
                    file: fileName,
                    line: i + 1,
                    id,
                    status: 'valid'
                };

                observations.push(observation);

                if (fileAnchors.has(id)) {
                    addError(
                        observation,
                        'duplicate_anchor',
                        `Повторное объявление якоря: ${id}`
                    );
                } else {
                    fileAnchors.set(id, i + 1);
                }
            }
        }

        anchors.set(fileName, fileAnchors);
    }
}

// Проверка внешнего URL.
function isExternalUrl(target) {
    return (
        /^[a-z][a-z0-9+.-]*:/i.test(target) ||
        target.startsWith('//')
    );
}

// Разрешение относительного пути.
function resolveLocalPath(sourceFile, targetPath) {
    let decodedPath;

    try {
        decodedPath = decodeURIComponent(targetPath);
    } catch {
        return {
            error: 'invalid_path'
        };
    }

    if (
        decodedPath.includes('\\') ||
        decodedPath.startsWith('/') ||
        /^[a-zA-Z]:/.test(decodedPath)
    ) {
        return {
            error: 'outside_root'
        };
    }

    // Пустой путь означает текущий файл.
    if (decodedPath === '') {
        return {
            path: sourceFile
        };
    }

    const directory = path.posix.dirname(sourceFile);

    const resolved = path.posix.normalize(
        path.posix.join(directory, decodedPath)
    );

    if (
        resolved === '..' ||
        resolved.startsWith('../') ||
        path.posix.isAbsolute(resolved)
    ) {
        return {
            error: 'outside_root'
        };
    }

    return {
        path: resolved
    };
}

// Добавление связи в граф.
function addGraphEdge(source, destination, line) {
    const key = `${source}\0${destination}`;

    if (!graph.has(key)) {
        graph.set(key, {
            from: source,
            to: destination,
            lines: []
        });
    }

    graph.get(key).lines.push(line);
}

// Проверка локальной ссылки.
function checkLocalLink(observation) {
    const target = observation.target;

    const hashIndex = target.indexOf('#');

    let targetPath = hashIndex === -1
        ? target
        : target.slice(0, hashIndex);

    const anchorId = hashIndex === -1
        ? null
        : target.slice(hashIndex + 1);

    // Удаляем query-параметры из пути.
    const queryIndex = targetPath.indexOf('?');

    if (queryIndex !== -1) {
        targetPath = targetPath.slice(0, queryIndex);
    }

    const result = resolveLocalPath(
        observation.file,
        targetPath
    );

    if (result.error) {
        addError(
            observation,
            result.error,
            'Недопустимый путь ссылки'
        );
        return;
    }

    const destination = result.path;

    // Проверяем существование файла.
    if (!files.has(destination)) {
        addError(
            observation,
            'missing_file',
            `Файл не найден: ${destination}`
        );
        return;
    }

    // Записываем связь между файлами.
    addGraphEdge(
        observation.file,
        destination,
        observation.line
    );

    if (anchorId === null || anchorId === '') {
        observation.status = 'valid';
        return;
    }

    let decodedAnchor;

    try {
        decodedAnchor = decodeURIComponent(anchorId);
    } catch {
        addError(
            observation,
            'invalid_anchor',
            'Некорректное кодирование якоря'
        );
        return;
    }

    const destinationAnchors = anchors.get(destination);

    if (!destinationAnchors.has(decodedAnchor)) {
        addError(
            observation,
            'missing_anchor',
            `Якорь ${decodedAnchor} не найден в ${destination}`
        );
        return;
    }

    const duplicate = observations.some(item =>
        item.type === 'anchor' &&
        item.file === destination &&
        item.id === decodedAnchor &&
        item.error === 'duplicate_anchor'
    );

    if (duplicate) {
        addError(
            observation,
            'duplicate_anchor',
            `Якорь ${decodedAnchor} объявлен повторно`
        );
        return;
    }

    observation.status = 'valid';
}

// Получение текста ссылки из токенов Markdown.
function getLinkText(children, startIndex) {
    let result = '';
    let depth = 0;

    for (let i = startIndex; i < children.length; i++) {
        const token = children[i];

        if (token.type === 'link_open') {
            depth++;
            continue;
        }

        if (token.type === 'link_close') {
            depth--;

            if (depth === 0) {
                break;
            }

            continue;
        }

        if (
            token.type === 'text' ||
            token.type === 'code_inline' ||
            token.type === 'image'
        ) {
            result += token.content;
        }
    }

    return result;
}

// Извлечение ссылок с помощью Markdown-парсера.
function extractLinks(content) {
    const tokens = md.parse(content, {});
    const result = [];

    // У inline-токенов внутри таблицы нет map: строку даёт
    // ближайший предыдущий tr_open.
    let rowLine = 1;

    for (const token of tokens) {
        if (token.type === 'tr_open' && token.map) {
            rowLine = token.map[0] + 1;
        }

        if (token.type !== 'inline' || !token.children) {
            continue;
        }

        const children = token.children;

        // token.map указывает на начало всего блока (абзаца),
        // а ссылка может стоять на любой его строке. Поэтому
        // прибавляем число переводов строки перед ссылкой.
        const firstLine = token.map ? token.map[0] + 1 : rowLine;
        let lineOffset = 0;

        for (let i = 0; i < children.length; i++) {
            const child = children[i];

            // Обычная Markdown-ссылка.
            if (child.type === 'link_open') {
                const target = child.attrGet('href');

                if (target !== null) {
                    result.push({
                        text: getLinkText(children, i),
                        target,
                        line: firstLine + lineOffset
                    });
                }
            }

            lineOffset += tokenNewlines(child);
        }
    }

    return result;
}

// Второй проход: проверка ссылок.
function checkLinks() {
    for (const [fileName, content] of files) {
        const links = extractLinks(content);

        for (const link of links) {
            const observation = {
                type: 'link',
                file: fileName,
                line: link.line,
                text: link.text,
                target: link.target,
                status: 'pending'
            };

            observations.push(observation);

            if (isExternalUrl(link.target)) {
                observation.status = 'unchecked_external';
                continue;
            }

            checkLocalLink(observation);
        }
    }
}

// Создание итогового отчёта.
function createReport() {
    const links = observations.filter(
        item => item.type === 'link'
    );

    const report = {
        summary: {
            files: files.size,

            checkedLinks: links.filter(
                item =>
                    item.status === 'valid' ||
                    item.status === 'error'
            ).length,

            validLinks: links.filter(
                item => item.status === 'valid'
            ).length,

            externalLinks: links.filter(
                item => item.status === 'unchecked_external'
            ).length,

            errors: errors.length
        },

        files: [...files.keys()].sort().map(fileName => ({
            path: fileName,

            anchors: [...anchors.get(fileName)].map(
                ([id, line]) => ({
                    id,
                    line
                })
            )
        })),

        observations,
        errors,
        graph: [...graph.values()]
    };

    fs.writeFileSync(
        outputFile,
        JSON.stringify(report, null, 2),
        'utf8'
    );

    return report;
}

// Главная функция.
function main() {
    readArchive();

    console.log(
        `Markdown-файлов найдено: ${files.size}`
    );

    collectAnchors();

    console.log('Первый проход: якоря собраны.');

    checkLinks();

    console.log('Второй проход: ссылки проверены.');

    const report = createReport();

    console.log('\nРезультаты проверки:');
    console.log(`Файлов: ${report.summary.files}`);
    console.log(`Проверено ссылок: ${report.summary.checkedLinks}`);
    console.log(`Корректных ссылок: ${report.summary.validLinks}`);
    console.log(`Внешних ссылок: ${report.summary.externalLinks}`);
    console.log(`Ошибок: ${report.summary.errors}`);

    console.log(`\nОтчёт сохранён: ${outputFile}`);
}

// Запуск программы.
try {
    main();
} catch (error) {
    console.error(`Ошибка: ${error.message}`);
    process.exitCode = 1;
}
