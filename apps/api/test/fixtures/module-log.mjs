// Run with `node --import`: appends the URL of every module the process loads to $MODULE_LOG.
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`
  import { appendFileSync } from "node:fs";
  export async function load(url, context, nextLoad) {
    appendFileSync(process.env.MODULE_LOG, url + "\\n");
    return nextLoad(url, context);
  }
`));
