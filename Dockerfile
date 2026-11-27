FROM node:20-slim

WORKDIR /app

# Install backend dependencies
COPY backend/package.json backend/package-lock.json* ./backend/
RUN cd backend && npm install --omit=dev --no-audit --no-fund

# Copy application source (backend + recovered frontend)
COPY backend ./backend
COPY frontend ./frontend
COPY frontend-ops ./frontend-ops

ENV NODE_ENV=production
ENV PORT=8080
# Frontend lives one level up from backend/src
ENV FRONTEND_DIR=/app/frontend
EXPOSE 8080

WORKDIR /app/backend
CMD ["sh", "start.sh"]
