#!/usr/bin/env bash
set -Eeuo pipefail

APP_DIR="/opt/filelab"
DATA_DIR="/var/lib/filelab"
WEB_DIR="/var/www/filelab"
ENV_FILE="/etc/filelab.env"
NODE_BIN="/usr/local/bin/node"

log() {
    echo
    echo "========== $1 =========="
}

fail() {
    echo "ОШИБКА: $1" >&2
    exit 1
}

if [[ "$EUID" -ne 0 ]]; then
    fail "Запустите скрипт через sudo: sudo bash deploy/install.sh"
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_DIR="$(dirname "$SCRIPT_DIR")"

[[ "$SOURCE_DIR" == "$APP_DIR" ]] ||
    fail "Исходники должны находиться в $APP_DIR"

log "ПРОВЕРКА ИСХОДНЫХ ФАЙЛОВ"

required_files=(
    package.json
    package-lock.json
    VERSION
    server.mjs
    worker.mjs
    db.mjs
    processor.mjs
    public/index.html
    .env.example
    deploy/systemd/filelab-api.service
    deploy/systemd/filelab-worker.service
    deploy/nginx/filelab
)

for file in "${required_files[@]}"; do
    [[ -f "$APP_DIR/$file" ]] || fail "Не найден файл: $file"
    echo "OK: $file"
done

log "ПРОВЕРКА NODE.JS"

[[ -x "$NODE_BIN" ]] ||
    fail "Не найден Node.js по пути $NODE_BIN"

NODE_VERSION="$("$NODE_BIN" --version)"
[[ "$NODE_VERSION" == v24.* ]] ||
    fail "Требуется Node.js версии 24.x, обнаружена $NODE_VERSION"

command -v npm >/dev/null 2>&1 ||
    fail "Не найден npm"

echo "Node.js: $NODE_VERSION"
echo "npm: $(npm --version)"

log "УСТАНОВКА NGINX"

if ! command -v nginx >/dev/null 2>&1; then
    apt-get update
    apt-get install -y nginx
fi

log "СИСТЕМНЫЙ ПОЛЬЗОВАТЕЛЬ"

getent group filelab >/dev/null ||
    groupadd --system filelab

if ! id filelab >/dev/null 2>&1; then
    useradd --system \
        --gid filelab \
        --home-dir "$DATA_DIR" \
        --shell /usr/sbin/nologin \
        --no-create-home \
        filelab
fi

log "КАТАЛОГИ ДАННЫХ"

install -d -o filelab -g filelab -m 0750 \
    "$DATA_DIR" \
    "$DATA_DIR/uploads" \
    "$DATA_DIR/results"

install -d -o root -g root -m 0755 "$WEB_DIR"

log "КОНФИГУРАЦИЯ ОКРУЖЕНИЯ"

if [[ ! -f "$ENV_FILE" ]]; then
    install -o root -g filelab -m 0640 \
        "$APP_DIR/.env.example" "$ENV_FILE"
    echo "Создан $ENV_FILE из .env.example"
else
    echo "$ENV_FILE уже существует — оставляем без изменений"
    chown root:filelab "$ENV_FILE"
    chmod 0640 "$ENV_FILE"
fi

log "УСТАНОВКА ЗАВИСИМОСТЕЙ"

cd "$APP_DIR"
npm ci --omit=dev

log "РАЗВЁРТЫВАНИЕ ВЕБ-ИНТЕРФЕЙСА"

install -o root -g root -m 0644 \
    "$APP_DIR/public/index.html" "$WEB_DIR/index.html"

log "УСТАНОВКА SYSTEMD"

install -o root -g root -m 0644 \
    "$APP_DIR/deploy/systemd/filelab-api.service" \
    /etc/systemd/system/filelab-api.service

install -o root -g root -m 0644 \
    "$APP_DIR/deploy/systemd/filelab-worker.service" \
    /etc/systemd/system/filelab-worker.service

log "НАСТРОЙКА NGINX"

install -o root -g root -m 0644 \
    "$APP_DIR/deploy/nginx/filelab" \
    /etc/nginx/sites-available/filelab

ln -sfn /etc/nginx/sites-available/filelab \
    /etc/nginx/sites-enabled/filelab

if [[ -L /etc/nginx/sites-enabled/default ]]; then
    rm /etc/nginx/sites-enabled/default
    echo "Отключена стандартная конфигурация Nginx"
fi

nginx -t

log "ЗАПУСК СЛУЖБ"

systemctl daemon-reload

systemctl enable \
    filelab-api.service \
    filelab-worker.service \
    nginx.service

systemctl restart \
    filelab-api.service \
    filelab-worker.service \
    nginx.service

log "ПРОВЕРКА СЛУЖБ"

for service in filelab-api filelab-worker nginx; do
    if systemctl is-active --quiet "$service"; then
        echo "OK: $service active"
    else
        systemctl status "$service" --no-pager || true
        fail "Служба $service не запущена"
    fi
done

log "УСТАНОВКА ЗАВЕРШЕНА"

echo "Версия приложения: $(cat "$APP_DIR/VERSION")"
echo "Проверка API: curl http://127.0.0.1/api/health"
echo "Веб-интерфейс: http://127.0.0.1/"
echo "Данные: $DATA_DIR"
