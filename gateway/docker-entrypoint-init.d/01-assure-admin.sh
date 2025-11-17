if [ -n "${ADMIN_EMAIL:-}" ] && [ -n "${ADMIN_PASSWORD:-}" ] && [ -n "${APP_URL:-}" ] && [ -n "${DATABASE_URL:-}" ]; then
    echo "INFO: Assuring admin user exists"
    node /app/out/assureAdmin.js
else
    echo "INFO: Skipping admin user assurance"
fi
