import { Router } from "express";
import { authorizeProject } from "../../core/project-authorization";
import { Err } from "../../core/errors";
import { sendError } from "../../server/errors";
import type { KernelServices } from "../../core/kernel";

export function createAwsEcsIdentityRouter(services: KernelServices): Router {
  const router = Router();

  router.get("/identity/:intentKey", async (req: any, res: any) => {
    try {
      if (!services.releaseIntents) {
        throw Err.startup("RELEASE_INTENT_SERVICE_UNAVAILABLE", "release intent service is unavailable");
      }
      if (!services.awsEcsIdentity) {
        throw Err.startup("AWS_ECS_IDENTITY_SERVICE_UNAVAILABLE", "AWS ECS identity service is unavailable");
      }

      const intentKey = typeof req.params?.intentKey === "string"
        ? req.params.intentKey.trim()
        : "";
      if (!intentKey || intentKey.length > 512) {
        throw Err.validation("INVALID_INTENT_KEY", "intent key is invalid");
      }

      const intent = await services.releaseIntents.getAuthoritative(intentKey);
      if (!intent) {
        throw Err.notFound("INTENT_NOT_FOUND", "intent not found");
      }
      if (!intent.projectId) {
        throw Err.integrity("PROJECT_MISSING", "intent has no project");
      }

      await authorizeProject(
        {
          engine: services.engine,
          audit: services.audit,
          memberships: services.memberships,
        },
        req.actor,
        "execution:read",
        intent.projectId,
      );

      const result = await services.awsEcsIdentity.resolve(intentKey);
      return res.json({
        requestId: String(req.requestId ?? "unknown"),
        data: result,
      });
    } catch (error) {
      return sendError(res, String(req.requestId ?? "unknown"), error);
    }
  });

  return router;
}