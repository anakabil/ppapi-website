# Citra server PPAPI: API dokumen + akun + penyajian situs statis (site/).
# Konteks build = akar repositori (lihat server/docker-compose.yml).
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=8080 \
    SITE_DIR=/app/site \
    RULES_FILE=/app/site/firestore.rules

WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server/src ./src
COPY server/tools ./tools
COPY site /app/site
# saklar backend: situs di VPS memakai server sendiri, bukan Firebase
RUN sed -i "s/backend: 'firebase'/backend: 'vps'/" /app/site/assets/js/config.js \
 && grep -q "backend: 'vps'" /app/site/assets/js/config.js

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
