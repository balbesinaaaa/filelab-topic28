
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import {
    db,
    claimNextJob,
    completeJob,
    failJob
} from "./db.mjs";

// --------------------------------------------------
// Основные пути и настройки
// --------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PROCESSOR_PATH = path.join(__dirname, "processor.mjs");
const DATA_DIR = process.env.DATA_DIR || "/var/lib/filelab";
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
const RESULT_DIR = path.join(DATA_DIR, "results");
const LOCK_PATH = path.join(DATA_DIR, "worker.lock");

const POLL_INTERVAL = 1000;
const CLEANUP_INTERVAL = 60 * 60 * 1000;

const FAILED_ARCHIVE_RETENTION = 24 * 60 * 60 * 1000;
const REPORT_RETENTION = 7 * 24 * 60 * 60 * 1000;
const ORPHAN_ARCHIVE_RETENTION = 24 * 60 * 60 * 1000;
const TEMP_FILE_RETENTION = 24 * 60 * 60 * 1000;

const parsedJobTimeout = Number.parseInt(
    process.env.WORKER_JOB_TIMEOUT_MS || "120000",
    10
);

const JOB_TIMEOUT =
    Number.isInteger(parsedJobTimeout) && parsedJobTimeout > 0 ? parsedJobTimeout : 120000;
const KILL_GRACE_PERIOD = 5000;

const MAX_OUTPUT_SIZE = 1024 * 1024;
const MAX_ERROR_LENGTH = 4000;

// Количество одновременно обрабатываемых заданий
const parsedConcurrency = Number.parseInt(
    process.env.WORKER_CONCURRENCY || "2",
    10
);

const CONCURRENCY =
    Number.isInteger(parsedConcurrency) &&
    parsedConcurrency >= 1 &&
    parsedConcurrency <= 8
        ? parsedConcurrency
        : 2;

// --------------------------------------------------
// Состояние Worker
// --------------------------------------------------

let isRunning = true;
let shutdownStarted = false;
let lastCleanup = 0;

const activeJobs = new Map();

// --------------------------------------------------
// Логирование
// --------------------------------------------------

function log(event, details = {}) {
    console.log(JSON.stringify({
        time: new Date().toISOString(),
        event,
        ...details
    }));
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// --------------------------------------------------
// Защита от запуска нескольких экземпляров Worker
// --------------------------------------------------

function isProcessRunning(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        if (error.code === "ESRCH") {
            return false;
        }

        if (error.code === "EPERM") {
            return true;
        }

        throw error;
    }
}

function acquireLock() {
    try {
        const fd = fs.openSync(LOCK_PATH, "wx");

        fs.writeFileSync(fd, String(process.pid));
        fs.closeSync(fd);

        log("worker_lock_acquired", {
            pid: process.pid
        });

        return;
    } catch (error) {
        if (error.code !== "EEXIST") {
            throw error;
        }
    }

    let existingPid = null;

    try {
        const value = fs.readFileSync(LOCK_PATH, "utf8").trim();
        existingPid = Number.parseInt(value, 10);
    } catch {
        existingPid = null;
    }

    if (
        Number.isInteger(existingPid) &&
        existingPid > 0 &&
        isProcessRunning(existingPid)
    ) {
        throw new Error(
            `Другой экземпляр Worker уже работает. PID: ${existingPid}`
        );
    }

    // Удаляем устаревший lock-файл
    fs.unlinkSync(LOCK_PATH);

    // Повторно пытаемся создать блокировку
    const fd = fs.openSync(LOCK_PATH, "wx");

    fs.writeFileSync(fd, String(process.pid));
    fs.closeSync(fd);

    log("worker_stale_lock_removed", {
        previousPid: existingPid
    });
}

function releaseLock() {
    try {
        const owner = fs.readFileSync(LOCK_PATH, "utf8").trim();

        if (owner === String(process.pid)) {
            fs.unlinkSync(LOCK_PATH);

            log("worker_lock_released", {
                pid: process.pid
            });
        }
    } catch (error) {
        log("worker_lock_release_error", {
            message: error.message
        });
    }
}

// --------------------------------------------------
// Проверка расположения файлов
// --------------------------------------------------

function isInsideDirectory(filePath, directory) {
    const relativePath = path.relative(
        path.resolve(directory),
        path.resolve(filePath)
    );

    return (
        relativePath !== "" &&
        !relativePath.startsWith("..") &&
        !path.isAbsolute(relativePath)
    );
}

// --------------------------------------------------
// Безопасное удаление файлов
// --------------------------------------------------

function removeFile(filePath, allowedDirectory) {
    if (!isInsideDirectory(filePath, allowedDirectory)) {
        log("file_removal_rejected", {
            path: filePath
        });

        return false;
    }

    try {
        if (!fs.existsSync(filePath)) {
            return false;
        }

        fs.unlinkSync(filePath);

        log("file_removed", {
            path: path.basename(filePath)
        });

        return true;
    } catch (error) {
        log("file_removal_error", {
            path: path.basename(filePath),
            message: error.message
        });

        return false;
    }
}

// --------------------------------------------------
// Очистка старых файлов
// --------------------------------------------------

function cleanupFiles() {
    log("cleanup_started");

    const now = Date.now();

    const jobs = db.prepare(`
        SELECT id, archive_path, result_path, status, finished_at
        FROM jobs
    `).all();

    const knownArchives = new Set(
        jobs.map(job => path.resolve(job.archive_path))
    );

    let deletedArchives = 0;
    let deletedReports = 0;
    let deletedOrphans = 0;
    let deletedTemporaryFiles = 0;

    // Очистка архивов и отчётов заданий
    for (const job of jobs) {
        if (!job.finished_at) {
            continue;
        }

        const finishedTime = Date.parse(job.finished_at);

        if (Number.isNaN(finishedTime)) {
            continue;
        }

        const age = now - finishedTime;

        if (
            job.status === "failed" &&
            age >= FAILED_ARCHIVE_RETENTION
        ) {
            if (removeFile(job.archive_path, UPLOAD_DIR)) {
                deletedArchives++;
            }
        }

        if (
            job.status === "completed" &&
            age >= REPORT_RETENTION
        ) {
            if (removeFile(job.result_path, RESULT_DIR)) {
                deletedReports++;
            }
        }
    }

    // Очистка ZIP, не зарегистрированных в базе
    if (fs.existsSync(UPLOAD_DIR)) {
        for (const filename of fs.readdirSync(UPLOAD_DIR)) {
            if (path.extname(filename).toLowerCase() !== ".zip") {
                continue;
            }

            const filePath = path.join(UPLOAD_DIR, filename);

            if (knownArchives.has(path.resolve(filePath))) {
                continue;
            }

            try {
                const stats = fs.statSync(filePath);

                if (now - stats.mtimeMs >= ORPHAN_ARCHIVE_RETENTION) {
                    if (removeFile(filePath, UPLOAD_DIR)) {
                        deletedOrphans++;
                    }
                }
            } catch (error) {
                log("orphan_archive_check_error", {
                    filename,
                    message: error.message
                });
            }
        }
    }

    // Очистка старых временных файлов результатов
    if (fs.existsSync(RESULT_DIR)) {
        for (const filename of fs.readdirSync(RESULT_DIR)) {
            if (!filename.endsWith(".tmp")) {
                continue;
            }

            const filePath = path.join(RESULT_DIR, filename);

            try {
                const stats = fs.statSync(filePath);

                if (now - stats.mtimeMs >= TEMP_FILE_RETENTION) {
                    if (removeFile(filePath, RESULT_DIR)) {
                        deletedTemporaryFiles++;
                    }
                }
            } catch (error) {
                log("temporary_file_check_error", {
                    filename,
                    message: error.message
                });
            }
        }
    }

    lastCleanup = now;

    log("cleanup_completed", {
        deletedArchives,
        deletedReports,
        deletedOrphans,
        deletedTemporaryFiles
    });
}

// --------------------------------------------------
// Ограниченное накопление вывода дочернего процесса
// --------------------------------------------------

function appendLimited(current, data) {
    const remaining = MAX_OUTPUT_SIZE - Buffer.byteLength(current);

    if (remaining <= 0) {
        return current;
    }

    const chunk = data.toString("utf8");

    if (Buffer.byteLength(chunk) <= remaining) {
        return current + chunk;
    }

    return current + Buffer.from(chunk).subarray(0, remaining).toString("utf8");
}

// --------------------------------------------------
// Запуск processor.mjs с тайм-аутом
// --------------------------------------------------

function runProcessor(job, temporaryPath) {
    return new Promise((resolve, reject) => {
        const child = spawn(
            process.execPath,
            [
                PROCESSOR_PATH,
                job.archive_path,
                temporaryPath
            ],
            {
                cwd: __dirname,
                stdio: ["ignore", "pipe", "pipe"]
            }
        );

        let output = "";
        let errorOutput = "";
        let timedOut = false;
        let spawnError = null;

        let timeoutTimer = null;
        let killTimer = null;

        child.stdout.on("data", data => {
            output = appendLimited(output, data);
        });

        child.stderr.on("data", data => {
            errorOutput = appendLimited(errorOutput, data);
        });

        child.on("error", error => {
            spawnError = error;
        });

        log("processor_started", {
            jobId: job.id,
            pid: child.pid ?? null
        });

        timeoutTimer = setTimeout(() => {
            timedOut = true;

            log("processor_timeout", {
                jobId: job.id,
                pid: child.pid ?? null,
                timeoutMs: JOB_TIMEOUT
            });

            child.kill("SIGTERM");

            killTimer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                    log("processor_force_kill", {
                        jobId: job.id,
                        pid: child.pid ?? null
                    });

                    child.kill("SIGKILL");
                }
            }, KILL_GRACE_PERIOD);
        }, JOB_TIMEOUT);

        child.on("close", (code, signal) => {
            clearTimeout(timeoutTimer);
            clearTimeout(killTimer);

            if (timedOut) {
                return reject(
                    new Error(`Превышено время обработки: ${JOB_TIMEOUT / 1000} секунд`)
                );
            }

            if (spawnError) {
                return reject(spawnError);
            }

            if (code !== 0) {
                const details = errorOutput.trim();

                return reject(
                    new Error(
                        details ||
                        `processor.mjs завершился с кодом ${code}, сигнал: ${signal}`
                    )
                );
            }

            log("processor_completed", {
                jobId: job.id,
                pid: child.pid ?? null
            });

            resolve({
                output,
                errorOutput
            });
        });
    });
}

// --------------------------------------------------
// Обработка одного задания
// --------------------------------------------------

async function processJob(job) {
    const temporaryPath = path.join(
        RESULT_DIR,
        `${job.id}.${randomUUID()}.tmp`
    );

    log("job_started", {
        jobId: job.id
    });

    try {
        if (!isInsideDirectory(job.archive_path, UPLOAD_DIR)) {
            throw new Error("Недопустимый путь исходного архива");
        }

        if (!isInsideDirectory(job.result_path, RESULT_DIR)) {
            throw new Error("Недопустимый путь файла результата");
        }

        if (!fs.existsSync(job.archive_path)) {
            throw new Error("Исходный ZIP-архив не найден");
        }

        if (!fs.statSync(job.archive_path).isFile()) {
            throw new Error("Исходный архив не является файлом");
        }

        // Удаляем возможный старый результат перед повторной обработкой
        removeFile(job.result_path, RESULT_DIR);

        // Processor пишет во временный файл
        const processorResult = await runProcessor(job, temporaryPath);

        if (processorResult.output.trim()) {
            log("processor_output", {
                jobId: job.id,
                output: processorResult.output.trim()
            });
        }

        if (processorResult.errorOutput.trim()) {
            log("processor_stderr", {
                jobId: job.id,
                output: processorResult.errorOutput.trim()
            });
        }

        if (!fs.existsSync(temporaryPath)) {
            throw new Error("Временный файл отчёта не был создан");
        }

        if (!fs.statSync(temporaryPath).isFile()) {
            throw new Error("Временный отчёт не является файлом");
        }

        // Проверяем корректность JSON
        JSON.parse(fs.readFileSync(temporaryPath, "utf8"));

        // Публикуем результат только после успешной проверки
        fs.renameSync(temporaryPath, job.result_path);

        // Отмечаем задание завершённым
        completeJob(job.id);

        // Удаляем исходный архив после успешной обработки
        removeFile(job.archive_path, UPLOAD_DIR);

        log("job_completed", {
            jobId: job.id,
            result: path.basename(job.result_path)
        });

    } catch (error) {
        removeFile(temporaryPath, RESULT_DIR);
        removeFile(job.result_path, RESULT_DIR);

        const message = String(error.message || error)
            .slice(0, MAX_ERROR_LENGTH);

        try {
            failJob(job.id, message);

            log("job_failed", {
                jobId: job.id,
                error: message
            });
        } catch (databaseError) {
            log("job_failure_database_error", {
                jobId: job.id,
                error: databaseError.message
            });

            throw databaseError;
        }
    }
}

// --------------------------------------------------
// Корректная остановка
// --------------------------------------------------

function requestShutdown(signal) {
    if (shutdownStarted) {
        return;
    }

    shutdownStarted = true;
    isRunning = false;

    log("shutdown_requested", {
        signal,
        activeJobs: activeJobs.size
    });
}

process.on("SIGINT", () => {
    requestShutdown("SIGINT");
});

process.on("SIGTERM", () => {
    requestShutdown("SIGTERM");
});

// --------------------------------------------------
// Основной цикл Worker
// --------------------------------------------------

async function startWorker() {
    acquireLock();

    try {
        // Lock уже получен: другой экземпляр Worker не выполняет задания.
        // Незавершённые задания отмечаем как прерванные, не запускаем повторно автоматически.
        const recovery = db.prepare(`
            UPDATE jobs
            SET status = 'failed',
                finished_at = ?,
                error = 'interrupted: Worker остановился во время обработки'
            WHERE status = 'processing'
        `).run(new Date().toISOString());

        log("worker_started", {
            pid: process.pid,
            concurrency: CONCURRENCY,
            recoveredJobs: recovery.changes,
            timeoutSeconds: JOB_TIMEOUT / 1000
        });

        // Первоначальная очистка
        try {
            cleanupFiles();
        } catch (error) {
            log("initial_cleanup_error", {
                message: error.message
            });
        }

        while (isRunning) {
            // Периодическая очистка
            if (Date.now() - lastCleanup >= CLEANUP_INTERVAL) {
                try {
                    cleanupFiles();
                } catch (error) {
                    log("cleanup_error", {
                        message: error.message
                    });
                }
            }

            // Заполняем свободные места параллельной обработки
            while (
                isRunning &&
                activeJobs.size < CONCURRENCY
            ) {
                const job = claimNextJob();

                if (!job) {
                    break;
                }

                const task = processJob(job)
                    .catch(error => {
                        log("worker_job_unhandled_error", {
                            jobId: job.id,
                            message: error.message
                        });
                    })
                    .finally(() => {
                        activeJobs.delete(job.id);
                    });

                activeJobs.set(job.id, task);
            }

            if (!isRunning) {
                break;
            }

            if (activeJobs.size === 0) {
                await sleep(POLL_INTERVAL);
            } else {
                await Promise.race([
                    ...activeJobs.values(),
                    sleep(POLL_INTERVAL)
                ]);
            }
        }

        // Не берём новые задания, но дожидаемся активных
        log("waiting_for_active_jobs", {
            count: activeJobs.size
        });

        await Promise.allSettled([...activeJobs.values()]);

    } finally {
        db.close();
        releaseLock();

        log("worker_stopped", {
            pid: process.pid
        });
    }
}

// --------------------------------------------------
// Запуск
// --------------------------------------------------

startWorker().catch(error => {
    log("worker_fatal_error", {
        message: error.message
    });

    try {
        db.close();
    } catch {
        // База могла быть уже закрыта
    }

    releaseLock();
    process.exitCode = 1;
});
