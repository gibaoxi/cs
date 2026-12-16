import node from "@prisma/composer/node";
import { compute, bucket, rawPostgres } from "@prisma/composer-prisma-cloud";

export default compute({
  name: "gistcloud",
  deps: {
    database: rawPostgres(),
    store: bucket(),
  },
  build: node({ module: import.meta.url, dir: "../dist", entry: "server.mjs" }),
});
