import { module } from "@prisma/composer";
import { bucket, rawPostgres } from "@prisma/composer-prisma-cloud";
import webService from "./src/service.ts";

export default module("gist-cloud", ({ provision }) => {
  const database = provision(rawPostgres({ name: "database" }));
  const store = provision(bucket({ name: "files" }));
  provision(webService, { deps: { database, store } });
});
