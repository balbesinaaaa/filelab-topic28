import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

// Определяем директорию проекта.
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// База данных хранится отдельно от установленного кода.
const DATA_DIR = process.env.DATA_DIR || "/var/lib/filelab";
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = path.join(DATA_DIR, "jobs.sqlite");

// Открываем базу.
export const db = new DatabaseSync(DB_PATH);

// API и Worker работают с одной базой из разных процессов.
// busy_timeout даёт SQLite время дождаться освобождения блокировки.
// WAL позволяет читателям работать параллельно с записью.
db.exec("PRAGMA busy_timeout = 5000");
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA synchronous = NORMAL");

// Создаём таблицу, если её ещё нет.
db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        archive_path TEXT NOT NULL,
        result_path TEXT NOT NULL,

        status TEXT NOT NULL DEFAULT 'queued'
            CHECK (status IN ('queued', 'processing', 'completed', 'failed')),

        error TEXT,

        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
    );
`);

// Добавление задания.
export function enqueueJob(id, archivePath, resultPath) {
    const statement = db.prepare(`
        INSERT INTO jobs (
            id,
            archive_path,
            result_path,
            status,
            created_at
        )
        VALUES (?, ?, ?, 'queued', ?)
    `);

    statement.run(
        id,
        archivePath,
        resultPath,
        new Date().toISOString()
    );
}

// Получение следующего задания из очереди.
export function claimNextJob() {
    db.exec("BEGIN IMMEDIATE");

    try {
        const job = db.prepare(`
            SELECT *
            FROM jobs
            WHERE status = 'queued'
            ORDER BY created_at ASC
            LIMIT 1
        `).get();

        if (!job) {
            db.exec("COMMIT");
            return null;
        }

        db.prepare(`
            UPDATE jobs
            SET status = 'processing',
                started_at = ?
            WHERE id = ? AND status = 'queued'
        `).run(new Date().toISOString(), job.id);

        db.exec("COMMIT");

        return {
            ...job,
            status: "processing"
        };
    } catch (error) {
        try {
            db.exec("ROLLBACK");
        } catch {
            // Не подменяем исходную ошибку ошибкой отката.
        }

        throw error;
    }
}

// Успешное завершение.
export function completeJob(id) {
    db.prepare(`
        UPDATE jobs
        SET status = 'completed',
            finished_at = ?,
            error = NULL
        WHERE id = ?
    `).run(new Date().toISOString(), id);
}

// Завершение с ошибкой.
export function failJob(id, errorMessage) {
    db.prepare(`
        UPDATE jobs
        SET status = 'failed',
            finished_at = ?,
            error = ?
        WHERE id = ?
    `).run(new Date().toISOString(), errorMessage, id);
}

// Получение одного задания.
export function getJob(id) {
    return db.prepare(`
        SELECT *
        FROM jobs
        WHERE id = ?
    `).get(id);
}

// Получение списка последних заданий.
export function getJobs(limit = 100) {
    const safeLimit = Math.min(
        Math.max(Number.parseInt(limit, 10) || 100, 1),
        100
    );

    return db.prepare(`
        SELECT *
        FROM jobs
        ORDER BY created_at DESC
        LIMIT ?
    `).all(safeLimit);
}
