import { module } from "@prisma/composer";
import webService from "./src/service.ts";

export default module("prisma-stream-relay", ({ provision }) => {
  provision(webService, { deps: {} });
});
