FROM node:20-alpine
WORKDIR /app
COPY server.mjs ./
ENV PORT=9000 HOST=0.0.0.0
EXPOSE 9000
CMD ["node", "server.mjs"]
