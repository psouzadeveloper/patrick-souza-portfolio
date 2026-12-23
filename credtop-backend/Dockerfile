FROM node:22-alpine
WORKDIR /app
COPY server.js test.js package.json ./
COPY public ./public
RUN mkdir -p /app/data/uploads
# Railway volume mounts root-owned; container must write SQLite/uploads there.
ENV DATA_DIR=/app/data PORT=3000
EXPOSE 3000
CMD ["node","server.js"]
