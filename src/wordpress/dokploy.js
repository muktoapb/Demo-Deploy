const { config } = require("../config");

// Small client for the Dokploy REST API (https://docs.dokploy.com/docs/api).
// Every call is POST/GET to `${DOKPLOY_URL}/api/<router>.<procedure>` with an x-api-key header.
function createDokployClient({
  baseUrl = config.wordpress.dokployUrl,
  apiKey = config.wordpress.dokployApiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30000
} = {}) {
  async function call(method, procedure, payload) {
    const url = new URL(`${baseUrl}/api/${procedure}`);
    const init = {
      method,
      headers: {
        "x-api-key": apiKey,
        accept: "application/json"
      },
      signal: AbortSignal.timeout(timeoutMs)
    };

    if (method === "GET") {
      for (const [key, value] of Object.entries(payload || {})) {
        url.searchParams.set(key, String(value));
      }
    } else {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(payload || {});
    }

    let response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      throw new Error(`Could not reach Dokploy (${procedure}): ${error.message}`);
    }

    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!response.ok) {
      const detail = typeof data === "object" && data
        ? data.message || data.error?.message || JSON.stringify(data).slice(0, 300)
        : String(data || response.statusText).slice(0, 300);
      throw new Error(`Dokploy ${procedure} failed (${response.status}): ${detail}`);
    }

    return data;
  }

  return {
    async createCompose({ name, appName, description, composeFile }) {
      const payload = {
        name,
        appName,
        description,
        environmentId: config.wordpress.dokployEnvironmentId,
        composeType: "docker-compose",
        sourceType: "raw",
        composeFile
      };
      if (config.wordpress.dokployServerId) payload.serverId = config.wordpress.dokployServerId;

      const created = await call("POST", "compose.create", payload);
      const composeId = created?.composeId;
      if (!composeId) throw new Error("Dokploy did not return a compose ID.");

      // Some Dokploy versions ignore composeFile/sourceType on create, so set them explicitly.
      await call("POST", "compose.update", { composeId, sourceType: "raw", composeFile });
      return composeId;
    },
    getCompose(composeId) {
      return call("GET", "compose.one", { composeId });
    },
    updateComposeFile(composeId, composeFile) {
      return call("POST", "compose.update", { composeId, sourceType: "raw", composeFile });
    },
    deploy(composeId) {
      return call("POST", "compose.deploy", { composeId, title: "Demo Deploy WordPress" });
    },
    redeploy(composeId) {
      return call("POST", "compose.redeploy", { composeId, title: "Demo Deploy PHP change" });
    },
    stop(composeId) {
      return call("POST", "compose.stop", { composeId });
    },
    start(composeId) {
      return call("POST", "compose.start", { composeId });
    },
    remove(composeId) {
      return call("POST", "compose.delete", { composeId, deleteVolumes: true });
    }
  };
}

module.exports = { createDokployClient };
