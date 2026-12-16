import node from "@prisma/composer/node";
import { compute } from "@prisma/composer-prisma-cloud";

export default compute({
  name: "http-proxy",
  deps: {},
  build: node({ module: import.meta.url, entry: "../dist/server.mjs" }),
});
