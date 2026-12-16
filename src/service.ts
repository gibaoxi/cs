import node from "@prisma/composer/node";
import { compute } from "@prisma/composer-prisma-cloud";

export default compute({
  name: "httpproxy",
  deps: {},
  build: node({
    module: import.meta.url,
    dir: "../dist",
    entry: "server.mjs",
  }),
});
