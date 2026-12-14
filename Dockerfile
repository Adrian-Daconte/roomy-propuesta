FROM node:22-alpine
WORKDIR /app
COPY server.js index.html robots.txt ./
COPY decisiones/index.html ./decisiones/index.html
ENV PORT=80 DATA_DIR=/data
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:80/salud || exit 1
CMD ["node", "server.js"]
