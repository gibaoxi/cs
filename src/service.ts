import node from "@prisma/composer/node";
import { compute } from "@prisma/composer-prisma-cloud";

export default compute({
  name: "http-proxy",
  build: node({ module: import.meta.url, entry: "../dist/server.mjs" }),
});
