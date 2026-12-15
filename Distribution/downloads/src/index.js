import { handleDownloadRequest } from "./analytics.mjs";

export default {
  async fetch(request, env, ctx) {
    return handleDownloadRequest(request, env, ctx);
  },
};
