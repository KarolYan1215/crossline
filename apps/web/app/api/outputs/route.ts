import { resolveAccessContext } from "../../../lib/access-guard";
import { fetchOutputsAhead, outputFolder } from "../../../lib/outputs";

/** The assistant's output folder: what every finished run handed over, by line and by task. */
export async function GET(request: Request) {
  const access = await resolveAccessContext(request);
  if ("response" in access) return access.response;
  // On a linked computer the runs whose folders are on the site are listed once their records are here.
  await fetchOutputsAhead(access.ctx);
  return Response.json(outputFolder(access.ctx), { headers: { "cache-control": "no-store" } });
}
