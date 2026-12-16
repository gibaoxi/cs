FROM node:20-alpine
WORKDIR /app
COPY package.json config.json index.js ./
EXPOSE 3000
CMD ["npm", "start"]
