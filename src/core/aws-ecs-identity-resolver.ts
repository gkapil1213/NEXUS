import { isIP } from "node:net";
import type { AwsCliRunner } from "./aws-traffic-router";
import type { AwsEcsResolverInput } from "./aws-ecs-identity-contract";
import { validateAwsEcsResolverConfig } from "./aws-ecs-identity-contract";

export type AwsEcsResolutionStatus = "VERIFIED" | "BLOCKED";

export interface AwsEcsResolution {
  status: AwsEcsResolutionStatus;
  reason: string;
  observedAt: number;
  providerDeploymentId: string | null;
  evidence: Record<string, unknown>;
}

type JsonObject = Record<string, any>;

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function arnMatches(value: unknown, service: string, region: string, account: string, resource: string): value is string {
  if (typeof value !== "string") return false;
  const prefix = `arn:aws:${service}:${region}:${account}:${resource}`; return value.startsWith(prefix) && value.length > prefix.length && !/\s/.test(value);
}

function parseJson(stdout: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return object(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export class AwsEcsIdentityResolver {
  constructor(
    private readonly runner: AwsCliRunner,
    private readonly timeoutMs = 30000,
  ) {}

  private blocked(reason: string, observedAt: number, evidence: Record<string, unknown> = {}): AwsEcsResolution {
    return { status: "BLOCKED", reason, observedAt, providerDeploymentId: null, evidence };
  }

  private async read(args: string[]): Promise<{ ok: true; data: JsonObject } | { ok: false; reason: string }> {
    let result: Awaited<ReturnType<AwsCliRunner["run"]>>; try { result = await this.runner.run(args, this.timeoutMs); } catch { return { ok: false, reason: "AWS_CLI_RUNNER_EXCEPTION" }; }
    if (!result.ok) return { ok: false, reason: result.reason ?? "AWS_CLI_FAILED" };
    const data = parseJson(result.stdout);
    if (!data) return { ok: false, reason: "AWS_RESPONSE_INVALID_JSON" };
    return { ok: true, data };
  }

  async resolve(input: AwsEcsResolverInput): Promise<AwsEcsResolution> {
    const observedAt = Date.now();
    const { config, identity } = input;

    if (input.schemaVersion !== 1) return this.blocked("UNSUPPORTED_INPUT_SCHEMA", observedAt);
    if (validateAwsEcsResolverConfig(config).length) return this.blocked("AWS_CONFIG_INVALID", observedAt);
    if (identity.intentStatus !== "KNOWN_GOOD" || identity.intentKind !== "DEPLOY") {
      return this.blocked("RELEASE_INTENT_NOT_ELIGIBLE", observedAt);
    }

    const accountMatch = /^arn:aws:ecs:([^:]+):([0-9]{12}):/.exec(config.clusterArn);
    const region = config.region;
    if (!accountMatch || accountMatch[1] !== region) return this.blocked("ECS_CLUSTER_ARN_SCOPE_MISMATCH", observedAt);
    const account = accountMatch[2];
    if (config.expectedAccountId && config.expectedAccountId !== account) {
      return this.blocked("EXPECTED_ACCOUNT_CONFIG_MISMATCH", observedAt);
    }
    if (!arnMatches(config.serviceArn, "ecs", region, account, "service/") ||
        !arnMatches(config.loadBalancerArn, "elasticloadbalancing", region, account, "loadbalancer/") ||
        !arnMatches(config.listenerArn, "elasticloadbalancing", region, account, "listener/") ||
        !arnMatches(config.ruleArn, "elasticloadbalancing", region, account, "listener-rule/") ||
        !arnMatches(config.targetGroupArn, "elasticloadbalancing", region, account, "targetgroup/")) {
      return this.blocked("AWS_RESOURCE_ARN_SCOPE_MISMATCH", observedAt);
    }

    const common = ["--region", region, "--no-cli-pager", "--output", "json"];
    const sts = await this.read(["sts", "get-caller-identity", ...common]);
    if (!sts.ok) return this.blocked(sts.reason, observedAt);
    if (sts.data.Account !== account || (config.expectedAccountId && sts.data.Account !== config.expectedAccountId)) {
      return this.blocked("AWS_STS_ACCOUNT_MISMATCH", observedAt, { observedAccountId: sts.data.Account ?? null });
    }

    const cluster = await this.read(["ecs", "describe-clusters", "--clusters", config.clusterArn, ...common]);
    if (!cluster.ok) return this.blocked(cluster.reason, observedAt);
    const clusters = array(cluster.data.clusters).filter(object);
    if (clusters.length !== 1 || clusters[0].clusterArn !== config.clusterArn || clusters[0].status !== "ACTIVE") {
      return this.blocked("ECS_CLUSTER_IDENTITY_MISMATCH", observedAt);
    }

    const service = await this.read(["ecs", "describe-services", "--cluster", config.clusterArn, "--services", config.serviceArn, ...common]);
    if (!service.ok) return this.blocked(service.reason, observedAt);
    const services = array(service.data.services).filter(object);
    if (services.length !== 1 || services[0].serviceArn !== config.serviceArn || services[0].clusterArn !== config.clusterArn || services[0].status !== "ACTIVE") {
      return this.blocked("ECS_SERVICE_IDENTITY_MISMATCH", observedAt);
    }

    const svc = services[0];
    const deployments = array(svc.deployments).filter(object);
    const primary = deployments.filter(d => d.status === "PRIMARY");
    if (primary.length !== 1 || typeof primary[0].id !== "string" || !primary[0].id.startsWith("ecs-svc/") ||
        typeof primary[0].taskDefinition !== "string" || primary[0].rolloutState !== "COMPLETED") {
      return this.blocked("ECS_PRIMARY_DEPLOYMENT_NOT_CONFIRMED", observedAt);
    }
    const deployment = primary[0];
    const serviceBindings = array(svc.loadBalancers).filter(object);
    if (!serviceBindings.some(b => b.targetGroupArn === config.targetGroupArn &&
        b.containerName === identity.containerName && b.containerPort === identity.containerPort)) {
      return this.blocked("ECS_SERVICE_LOAD_BALANCER_BINDING_MISMATCH", observedAt);
    }
    if (!Number.isSafeInteger(svc.runningCount) || svc.runningCount < 1) {
      return this.blocked("ECS_SERVICE_HAS_NO_RUNNING_TASKS", observedAt);
    }

    const listed = await this.read(["ecs", "list-tasks", "--cluster", config.clusterArn, "--service-name", config.serviceArn, "--desired-status", "RUNNING", ...common]);
    if (!listed.ok) return this.blocked(listed.reason, observedAt);
    const taskArns = array(listed.data.taskArns).filter((x): x is string => typeof x === "string" && x.length > 0);
    if (taskArns.length !== svc.runningCount || taskArns.length === 0) {
      return this.blocked("ECS_RUNNING_TASK_COUNT_MISMATCH", observedAt, { listedTaskCount: taskArns.length, serviceRunningCount: svc.runningCount });
    }

    const described = await this.read(["ecs", "describe-tasks", "--cluster", config.clusterArn, "--tasks", ...taskArns, ...common]);
    if (!described.ok) return this.blocked(described.reason, observedAt);
    const tasks = array(described.data.tasks).filter(object);
    if (tasks.length !== taskArns.length || array(described.data.failures).length > 0) {
      return this.blocked("ECS_TASK_DESCRIBE_INCOMPLETE", observedAt);
    }

    const taskDefinitionArn = deployment.taskDefinition;
    const taskDefinition = await this.read(["ecs", "describe-task-definition", "--task-definition", taskDefinitionArn, ...common]);
    if (!taskDefinition.ok) return this.blocked(taskDefinition.reason, observedAt);
    const definition = object(taskDefinition.data.taskDefinition) ? taskDefinition.data.taskDefinition : null;
    if (!definition || definition.taskDefinitionArn !== taskDefinitionArn) {
      return this.blocked("ECS_TASK_DEFINITION_IDENTITY_MISMATCH", observedAt);
    }
    const definitions = array(definition.containerDefinitions).filter(object);
    const containerDefinition = definitions.find(c => c.name === identity.containerName);
    if (!containerDefinition || typeof containerDefinition.image !== "string") {
      return this.blocked("ECS_CONTAINER_DEFINITION_MISSING", observedAt);
    }
    const expectedImage = `${identity.imageRepository}:${identity.imageTag}`;
    if (containerDefinition.image !== expectedImage && containerDefinition.image !== `${identity.imageRepository}@${identity.imageDigest}`) {
      return this.blocked("ECS_TASK_DEFINITION_IMAGE_MISMATCH", observedAt);
    }
    if (!array(containerDefinition.portMappings).some((p: any) => object(p) && p.containerPort === identity.containerPort)) {
      return this.blocked("ECS_TASK_DEFINITION_PORT_MISMATCH", observedAt);
    }

    const taskEvidence: Array<Record<string, unknown>> = [];
    for (const task of tasks) {
      if (task.lastStatus !== "RUNNING" || task.clusterArn !== config.clusterArn ||
          task.taskDefinitionArn !== taskDefinitionArn ||
          task.group !== `service:${config.serviceArn.split("/").pop()}`) {
        return this.blocked("ECS_TASK_SERVICE_OR_DEPLOYMENT_MISMATCH", observedAt);
      }
      const containers = array(task.containers).filter(object);
      const container = containers.find(c => c.name === identity.containerName);
      if (!container || container.lastStatus !== "RUNNING" || container.imageDigest !== identity.imageDigest) {
        return this.blocked("ECS_RUNNING_CONTAINER_DIGEST_MISMATCH", observedAt);
      }
      const attachment = array(task.attachments).filter(object).find(a => a.type === "ElasticNetworkInterface");
      const privateIp = array(attachment?.details).filter(object).find(d => d.name === "privateIPv4Address")?.value;
      if (config.expectedTargetType !== "ip" || attachment?.status !== "ATTACHED" || typeof privateIp !== "string" ||
          isIP(privateIp) !== 4) {
        return this.blocked("ECS_TASK_NETWORK_TARGET_NOT_VERIFIABLE", observedAt);
      }
      taskEvidence.push({ taskArn: task.taskArn, imageDigest: container.imageDigest, containerName: container.name, privateIp, containerPort: identity.containerPort });
    }

    const loadBalancers = await this.read(["elbv2", "describe-load-balancers", "--load-balancer-arns", config.loadBalancerArn, ...common]);
    if (!loadBalancers.ok) return this.blocked(loadBalancers.reason, observedAt);
    const lbs = array(loadBalancers.data.LoadBalancers).filter(object);
    if (lbs.length !== 1 || lbs[0].LoadBalancerArn !== config.loadBalancerArn || !object(lbs[0].State) || lbs[0].State.Code !== "active") return this.blocked("ELB_LOAD_BALANCER_IDENTITY_MISMATCH", observedAt);
    const listeners = await this.read(["elbv2", "describe-listeners", "--load-balancer-arn", config.loadBalancerArn, ...common]);
    if (!listeners.ok) return this.blocked(listeners.reason, observedAt);
    const listenerRows = array(listeners.data.Listeners).filter(object);
    const selectedListeners = listenerRows.filter(x => x.ListenerArn === config.listenerArn && x.LoadBalancerArn === config.loadBalancerArn);
    if (selectedListeners.length !== 1) return this.blocked("ELB_LISTENER_OWNERSHIP_MISMATCH", observedAt);
    const rules = await this.read(["elbv2", "describe-rules", "--listener-arn", config.listenerArn, ...common]);
    if (!rules.ok) return this.blocked(rules.reason, observedAt);
    const ruleRows = array(rules.data.Rules).filter(object);
    const selectedRules = ruleRows.filter(x => x.RuleArn === config.ruleArn && x.IsDefault !== true);
    if (selectedRules.length !== 1) return this.blocked("ELB_LISTENER_RULE_IDENTITY_MISMATCH", observedAt);
    const actions = array(selectedRules[0].Actions).filter(object);
    const forward = actions.filter(x => x.Type === "forward");
    if (forward.length !== 1) return this.blocked("ELB_RULE_FORWARD_ACTION_MISSING", observedAt);
    const forwardAction = forward[0];
    const forwardGroups = array(object(forwardAction.ForwardConfig) ? forwardAction.ForwardConfig.TargetGroups : null).filter(object);
    const forwardedArns = forwardGroups.map(x => x.TargetGroupArn).filter((x): x is string => typeof x === "string" && x.length > 0);
    if (typeof forwardAction.TargetGroupArn === "string") forwardedArns.push(forwardAction.TargetGroupArn);
    if (forwardedArns.length !== 1 || forwardedArns[0] !== config.targetGroupArn) return this.blocked("ELB_RULE_TARGET_GROUP_FORWARD_MISMATCH", observedAt);
    const targetGroups = await this.read(["elbv2", "describe-target-groups", "--target-group-arns", config.targetGroupArn, ...common]);
    if (!targetGroups.ok) return this.blocked(targetGroups.reason, observedAt);
    const groups = array(targetGroups.data.TargetGroups).filter(object);
    if (groups.length !== 1 || groups[0].TargetGroupArn !== config.targetGroupArn ||
        groups[0].TargetType !== config.expectedTargetType || groups[0].Port !== config.targetPort ||
        !array(groups[0].LoadBalancerArns).includes(config.loadBalancerArn)) {
      return this.blocked("ELB_TARGET_GROUP_IDENTITY_MISMATCH", observedAt);
    }

    const health = await this.read(["elbv2", "describe-target-health", "--target-group-arn", config.targetGroupArn, ...common]);
    if (!health.ok) return this.blocked(health.reason, observedAt);
    const targets = array(health.data.TargetHealthDescriptions).filter(object);
    if (targets.length !== taskEvidence.length) return this.blocked("ELB_TARGET_COUNT_MISMATCH", observedAt);
    const expectedTargets = new Set(taskEvidence.map(task => `${String(task.privateIp)}:${config.targetPort}`));
    const observedTargets = new Set<string>();
    for (const target of targets) {
      if (!object(target.Target) || !object(target.TargetHealth) || typeof target.Target.Id !== "string" || target.Target.Port !== config.targetPort) return this.blocked("ELB_TARGET_HEALTH_NOT_VERIFIED", observedAt);
      const key = `${target.Target.Id}:${target.Target.Port}`;
      if (observedTargets.has(key) || !expectedTargets.has(key) || target.TargetHealth.State !== "healthy") return this.blocked("ELB_TARGET_HEALTH_NOT_VERIFIED", observedAt);
      observedTargets.add(key);
    }
    if (observedTargets.size !== expectedTargets.size) return this.blocked("ELB_TARGET_MAPPING_INCOMPLETE", observedAt);

    return {
      status: "VERIFIED",
      reason: "AWS_ECS_WORKLOAD_IDENTITY_VERIFIED",
      observedAt,
      providerDeploymentId: deployment.id,
      evidence: {
        accountId: sts.data.Account,
        region,
        clusterArn: config.clusterArn,
        serviceArn: config.serviceArn,
        deploymentId: deployment.id,
        taskDefinitionArn,
        targetGroupArn: config.targetGroupArn,
        tasks: taskEvidence,
        targetHealthCount: targets.length,
      },
    };
  }
}