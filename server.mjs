
import express from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { enqueueJob, getJob, getJobs } from "./db.mjs";

// Путь к директории проекта
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Основные настройки
const app = express();
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number.parseInt(process.env.PORT || "3000", 10);
const VERSION = fs.readFileSync(path.join(__dirname, "VERSION"), "utf8").trim();
const TOPIC = "28";

const DATA_DIR = process.env.DATA_DIR || "/var/lib/filelab";
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
const RESULT_DIR = path.join(DATA_DIR, "results");
const PUBLIC_DIR = process.env.PUBLIC_DIR || "/var/www/filelab";

// Создаём необходимые директории
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(RESULT_DIR, { recursive: true });

// Внутренние статусы БД преобразуем в статусы API
const STATE_MAP = {
    queued: "queued",
    processing: "running",
    completed: "succeeded",
    failed: "failed"
};

// Проверка формата ID
function isValidId(id) {
    return /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

// Формирование единого описания задания для API
function formatJob(job) {
    let error = null;
    const results = [];

    if (job.status === "failed") {
        const isInterrupted =
            typeof job.error === "string" &&
            job.error.startsWith("interrupted:");

        error = {
            code: isInterrupted ? "interrupted" : "processing_failed",
            message: job.error || "Обработка завершилась ошибкой"
        };
    }

    if (job.status === "completed" && fs.existsSync(job.result_path)) {
        const stats = fs.statSync(job.result_path);

        if (stats.isFile()) {
            results.push({
                name: "links.json",
                size: stats.size,
                url: `/api/jobs/${encodeURIComponent(job.id)}/results/links.json`
            });
        }
    }

    return {
        id: job.id,
        state: STATE_MAP[job.status] || job.status,
        createdAt: job.created_at,
        startedAt: job.started_at,
        finishedAt: job.finished_at,
        error,
        results
    };
}

// Удаление файла при ошибке создания задания
function removeUploadedFile(file) {
    if (file?.path && fs.existsSync(file.path)) {
        fs.unlinkSync(file.path);
    }
}

// Настройка сохранения загружаемых архивов
const storage = multer.diskStorage({
    destination: (req, file, callback) => {
        callback(null, UPLOAD_DIR);
    },

    filename: (req, file, callback) => {
        callback(null, `${randomUUID()}.zip`);
    }
});

// Настройка загрузки файлов
const upload = multer({
    storage,

    limits: {
        fileSize: 10 * 1024 * 1024,
        files: 1,
        fields: 5,
        fieldSize: 64 * 1024
    },

    fileFilter: (req, file, callback) => {
        const extension = path.extname(file.originalname).toLowerCase();

        if (extension !== ".zip") {
            const error = new Error("Разрешены только ZIP-архивы");
            error.code = "INVALID_FILE_TYPE";
            return callback(error);
        }

        callback(null, true);
    }
});

// Проверка работоспособности сервера
app.get("/api/health", (req, res) => {
    res.status(200).json({
        status: "ok",
        version: VERSION,
        topic: TOPIC
    });
});

// Создание нового задания
app.post("/api/jobs", upload.array("files", 1), (req, res) => {
    const files = req.files || [];

    // Для темы 28 параметры обработки не предусмотрены.
    // Поэтому принимается только пустой JSON-объект: "{}".
    if (typeof req.body.params !== "string") {
        files.forEach(removeUploadedFile);

        return res.status(400).json({
            error: {
                code: "invalid_params",
                message: 'Необходимо передать поле params со значением "{}"'
            }
        });
    }

    let params;

    try {
        params = JSON.parse(req.body.params);
    } catch {
        files.forEach(removeUploadedFile);

        return res.status(400).json({
            error: {
                code: "invalid_params",
                message: "Поле params должно содержать корректный JSON"
            }
        });
    }

    if (
        params === null ||
        typeof params !== "object" ||
        Array.isArray(params) ||
        Object.keys(params).length !== 0
    ) {
        files.forEach(removeUploadedFile);

        return res.status(400).json({
            error: {
                code: "invalid_params",
                message: "Тема 28 не поддерживает дополнительные параметры. Используйте {}"
            }
        });
    }

    // Для темы 28 требуется ровно один ZIP-архив
    if (files.length !== 1) {
        files.forEach(removeUploadedFile);

        return res.status(400).json({
            error: {
                code: "missing_file",
                message: 'Необходимо загрузить один ZIP-архив в поле "files"'
            }
        });
    }

    const file = files[0];
    const id = randomUUID();
    const resultPath = path.join(RESULT_DIR, `${id}.json`);

    try {
        enqueueJob(id, file.path, resultPath);

        return res.status(202).json({
            id,
            state: "queued"
        });
    } catch (error) {
        removeUploadedFile(file);

        console.error("Ошибка создания задания:", error);

        return res.status(500).json({
            error: {
                code: "job_creation_failed",
                message: "Не удалось создать задание"
            }
        });
    }
});

// Получение списка последних заданий
app.get("/api/jobs", (req, res) => {
    const jobs = getJobs(100);

    res.status(200).json({
        jobs: jobs.map(formatJob)
    });
});

// Получение информации об одном задании
app.get("/api/jobs/:id", (req, res) => {
    const { id } = req.params;

    if (!isValidId(id)) {
        return res.status(400).json({
            error: {
                code: "invalid_id",
                message: "Некорректный формат ID задания"
            }
        });
    }

    const job = getJob(id);

    if (!job) {
        return res.status(404).json({
            error: {
                code: "job_not_found",
                message: "Задание не найдено"
            }
        });
    }

    res.status(200).json(formatJob(job));
});

// Получение результата задания
app.get("/api/jobs/:id/results/:name", (req, res) => {
    const { id, name } = req.params;

    if (!isValidId(id)) {
        return res.status(400).json({
            error: {
                code: "invalid_id",
                message: "Некорректный формат ID задания"
            }
        });
    }

    const job = getJob(id);

    if (!job) {
        return res.status(404).json({
            error: {
                code: "job_not_found",
                message: "Задание не найдено"
            }
        });
    }

    if (name !== "links.json") {
        return res.status(404).json({
            error: {
                code: "result_not_found",
                message: "Такой файл результата не существует"
            }
        });
    }

    if (job.status === "queued" || job.status === "processing") {
        return res.status(409).json({
            error: {
                code: "result_not_ready",
                message: "Обработка задания ещё не завершена"
            }
        });
    }

    if (job.status === "failed") {
        return res.status(422).json({
            error: {
                code: "job_failed",
                message: job.error || "Не удалось обработать архив"
            }
        });
    }

    // Дополнительная проверка расположения файла
    const resultPath = path.resolve(job.result_path);
    const relativePath = path.relative(RESULT_DIR, resultPath);

    if (
        relativePath.startsWith("..") ||
        path.isAbsolute(relativePath) ||
        !fs.existsSync(resultPath) ||
        !fs.statSync(resultPath).isFile()
    ) {
        return res.status(404).json({
            error: {
                code: "result_missing",
                message: "Файл результата не найден"
            }
        });
    }

    res.download(resultPath, "links.json", (error) => {
        if (error) {
            console.error("Ошибка отправки результата:", error);

            if (!res.headersSent) {
                res.status(500).json({
                    error: {
                        code: "result_download_failed",
                        message: "Не удалось отправить файл результата"
                    }
                });
            }
        }
    });
});

// Раздача файлов веб-интерфейса
app.use(express.static(PUBLIC_DIR));

// Обработка ошибок загрузки и других ошибок API
app.use((err, req, res, next) => {
    if (res.headersSent) {
        return next(err);
    }

    if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
            return res.status(413).json({
                error: {
                    code: "file_too_large",
                    message: "Размер архива превышает 10 MiB"
                }
            });
        }

        if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") {
            return res.status(400).json({
                error: {
                    code: "invalid_file_count",
                    message: 'Для темы 28 необходимо передать один ZIP-архив в поле "files"'
                }
            });
        }

        return res.status(400).json({
            error: {
                code: "upload_error",
                message: "Ошибка при загрузке файла"
            }
        });
    }

    if (err.code === "INVALID_FILE_TYPE") {
        return res.status(400).json({
            error: {
                code: "invalid_file_type",
                message: err.message
            }
        });
    }

    console.error("Ошибка сервера:", err);

    res.status(500).json({
        error: {
            code: "internal_error",
            message: "Внутренняя ошибка сервера"
        }
    });
});

// Запуск сервера
app.listen(PORT, HOST, () => {
    console.log(`Сервер запущен на порту ${PORT}`);
    console.log(`Тема: ${TOPIC}`);
});
