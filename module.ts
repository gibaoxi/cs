import { module } from "@prisma/composer";
import webService from "./src/service.ts";

export default module("prisma-edge-relay", ({ provision }) => {
  provision(webService);
});
