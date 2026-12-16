import { module } from "@prisma/composer";
import webService from "./src/service.ts";

export default module("prisma-http-proxy", ({ provision }) => {
  provision(webService, { deps: {} });
});
