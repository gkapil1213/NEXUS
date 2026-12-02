import type { ReleaseDeploymentIntent } from "./execution-store";
import type { ReleaseDeploymentIntentService } from "./release-deployment-intent";
import {
  createAwsEcsResolverInput,
  type AwsEcsResolverConfig,
} from "./aws-ecs-identity-contract";
import {
  AwsEcsIdentityResolver,
  type AwsEcsResolution,
} from "./aws-ecs-identity-resolver";

export type AwsEcsIdentityServiceResult =
  | AwsEcsResolution
  | {
      status: "BLOCKED";
      reason: string;
      observedAt: number;
      providerDeploymentId: null;
      evidence: Record<string, unknown>;
    };

type IntentReader = Pick<ReleaseDeploymentIntentService, "getAuthoritative">;
type IdentityResolver = Pick<AwsEcsIdentityResolver, "resolve">;
type Environment = Record<string, string | undefined>;

function blocked(reason: string, evidence: Record<string, unknown> = {}): AwsEcsIdentityServiceResult {
  return {
    status: "BLOCKED",
    reason,
    observedAt: Date.now(),
    providerDeploymentId: null,
    evidence,
  };
}

export function readAwsEcsResolverConfig(env: Environment): AwsEcsResolverConfig | null {
  const region = env.NEXUS_AWS_REGION?.trim();
  const clusterArn = env.NEXUS_AWS_ECS_CLUSTER_ARN?.trim();
  const serviceArn = env.NEXUS_AWS_ECS_SERVICE_ARN?.trim();
  const loadBalancerArn = env.NEXUS_AWS_LOAD_BALANCER_ARN?.trim();
  const listenerArn = env.NEXUS_AWS_LISTENER_ARN?.trim();
  const ruleArn = env.NEXUS_AWS_RULE_ARN?.trim();
  const targetGroupArn = env.NEXUS_AWS_TARGET_GROUP_ARN?.trim();
  const targetPortText = env.NEXUS_AWS_TARGET_PORT?.trim();
  const targetType = env.NEXUS_AWS_TARGET_TYPE?.trim();

  if (
    !region || !clusterArn || !serviceArn || !loadBalancerArn ||
    !listenerArn || !ruleArn || !targetGroupArn || !targetPortText || !targetType
  ) return null;

  const targetPort = Number(targetPortText);
  if (!Number.isSafeInteger(targetPort) || targetPort < 1 || targetPort > 65535) return null;
  if (targetType !== "ip" && targetType !== "instance") return null;

  const expectedAccountId = env.NEXUS_AWS_EXPECTED_ACCOUNT_ID?.trim();

  return {
    region,
    clusterArn,
    serviceArn,
    loadBalancerArn,
    listenerArn,
    ruleArn,
    targetGroupArn,
    targetPort,
    expectedTargetType: targetType,
    ...(expectedAccountId ? { expectedAccountId } : {}),
  };
}

/**
 * Explicitly invoked, read-only lookup of the AWS identity associated with
 * an existing authoritative KNOWN_GOOD deployment intent.
 *
 * Construction is inert. This service never creates intents, activates
 * deployments, changes traffic, or performs AWS mutations.
 */
export class AwsEcsIdentityService {
  constructor(
    private readonly intents: IntentReader,
    private readonly resolver: IdentityResolver,
    private readonly getEnvironment: () => Environment = () => process.env,
  ) {}

  async resolve(intentKey: string): Promise<AwsEcsIdentityServiceResult> {
    if (typeof intentKey !== "string" || !intentKey.trim()) {
      return blocked("INVALID_INTENT_KEY");
    }

    let intent: ReleaseDeploymentIntent | undefined;
    try {
      intent = await this.intents.getAuthoritative(intentKey.trim());
    } catch {
      return blocked("AUTHORITATIVE_INTENT_LOOKUP_FAILED");
    }

    if (!intent) return blocked("RELEASE_INTENT_NOT_FOUND");

    let config: AwsEcsResolverConfig | null;
    try {
      config = readAwsEcsResolverConfig(this.getEnvironment());
    } catch {
      return blocked("AWS_ECS_CONFIGURATION_UNAVAILABLE");
    }

    if (!config) return blocked("AWS_ECS_CONFIGURATION_MISSING");

    if (config.expectedTargetType !== "ip") {
      return blocked("AWS_ECS_TARGET_TYPE_UNSUPPORTED", {
        expectedTargetType: config.expectedTargetType,
        supportedTargetTypes: ["ip"],
      });
    }

    const prepared = createAwsEcsResolverInput(intent, config);
    if (!prepared.valid) {
      return blocked("AWS_ECS_INPUT_INVALID", {
        issues: prepared.issues,
      });
    }

    try {
      return await this.resolver.resolve(prepared.input);
    } catch {
      return blocked("AWS_ECS_RESOLVER_EXCEPTION");
    }
  }
}