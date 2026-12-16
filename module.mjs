import { appRoot } from "@prisma/composer";
import { variable } from "@prisma/composer-prisma-cloud";
import webService from "./src/service.ts";

export default appRoot("prisma-fileshare-demo", ({ provision }) => {
  const accessToken = provision(variable.secret({ name: "ACCESS_TOKEN" })); // Gates the relay with HTTP Basic auth when set.
  provision(webService, { input: { accessToken } });
});
