import type { AwsEcsResolverInput } from "../src/core/aws-ecs-identity-contract";
import type { AwsCliRunner, AwsCommandResult } from "../src/core/aws-traffic-router";
import { AwsEcsIdentityResolver } from "../src/core/aws-ecs-identity-resolver";

const account = "123456789012";
const region = "ap-south-1";
const clusterArn = `arn:aws:ecs:${region}:${account}:cluster/nexus`;
const serviceArn = `arn:aws:ecs:${region}:${account}:service/nexus/service`;
const lbArn = `arn:aws:elasticloadbalancing:${region}:${account}:loadbalancer/app/nexus/abc`;
const listenerArn = `arn:aws:elasticloadbalancing:${region}:${account}:listener/app/nexus/abc/def`;
const ruleArn = `arn:aws:elasticloadbalancing:${region}:${account}:listener-rule/app/nexus/abc/def/ghi`;
const tgArn = `arn:aws:elasticloadbalancing:${region}:${account}:targetgroup/nexus/abc`;
const taskArn = `arn:aws:ecs:${region}:${account}:task/nexus/0123456789abcdef`;
const taskDefinitionArn = `arn:aws:ecs:${region}:${account}:task-definition/nexus:7`;
const deploymentId = "ecs-svc/1234567890123456789";
const privateIp = "10.0.1.10";
const imageDigest = "sha256:" + "d".repeat(64);

function check(value: boolean, message: string): void {
  if (!value) throw new Error("ASSERTION_FAILED: " + message);
  console.log("PASS: " + message);
}

function fixture(): Record<string, unknown> {
  return {
    "sts get-caller-identity": { Account: account },
    "ecs describe-clusters": { clusters: [{ clusterArn, status: "ACTIVE" }] },
    "ecs describe-services": {
      services: [{
        serviceArn, clusterArn, status: "ACTIVE", runningCount: 1,
        deployments: [{ status: "PRIMARY", id: deploymentId, taskDefinition: taskDefinitionArn, rolloutState: "COMPLETED" }],
        loadBalancers: [{ targetGroupArn: tgArn, containerName: "nexus-service", containerPort: 8080 }],
      }],
    },
    "ecs list-tasks": { taskArns: [taskArn] },
    "ecs describe-tasks": {
      tasks: [{
        taskArn, lastStatus: "RUNNING", clusterArn, taskDefinitionArn,
        group: "service:service",
        containers: [{ name: "nexus-service", lastStatus: "RUNNING", imageDigest }],
        attachments: [{
          type: "ElasticNetworkInterface", status: "ATTACHED",
          details: [{ name: "privateIPv4Address", value: privateIp }],
        }],
      }],
      failures: [],
    },
    "ecs describe-task-definition": {
      taskDefinition: {
        taskDefinitionArn,
        containerDefinitions: [{
          name: "nexus-service", image: "nexus/service:release-310",
          portMappings: [{ containerPort: 8080 }],
        }],
      },
    },
    "elbv2 describe-load-balancers": {
      LoadBalancers: [{ LoadBalancerArn: lbArn, State: { Code: "active" } }],
    },
    "elbv2 describe-listeners": {
      Listeners: [{ ListenerArn: listenerArn, LoadBalancerArn: lbArn }],
    },
    "elbv2 describe-rules": {
      Rules: [{
        RuleArn: ruleArn, IsDefault: false,
        Actions: [{ Type: "forward", TargetGroupArn: tgArn }],
      }],
    },
    "elbv2 describe-target-groups": {
      TargetGroups: [{
        TargetGroupArn: tgArn, TargetType: "ip", Port: 8080,
        LoadBalancerArns: [lbArn],
      }],
    },
    "elbv2 describe-target-health": {
      TargetHealthDescriptions: [{
        Target: { Id: privateIp, Port: 8080 },
        TargetHealth: { State: "healthy" },
      }],
    },
  };
}

function input(): AwsEcsResolverInput {
  return {
    schemaVersion: 1,
    requestedAt: 1000,
    config: {
      region, expectedAccountId: account, clusterArn, serviceArn,
      loadBalancerArn: lbArn, listenerArn, ruleArn, targetGroupArn: tgArn,
      targetPort: 8080, expectedTargetType: "ip",
    },
    identity: {
      intentKey: "intent-310", intentKind: "DEPLOY", intentStatus: "KNOWN_GOOD",
      projectId: "project-310", environment: "production", releaseId: "release-310",
      executionId: "execution-310", attemptId: "attempt-310",
      artifactId: "artifact-310", artifactDigest: "sha256:" + "a".repeat(64),
      commitSha: "b".repeat(40), imageRepository: "nexus/service", imageTag: "release-310",
      imageId: null, imageDigest, containerName: "nexus-service", containerPort: 8080,
      nexusDeploymentId: "nexus-deployment-310", provider: "aws",
      providerDeploymentId: null,
    },
  };
}

class FakeRunner implements AwsCliRunner {
  readonly calls: string[][] = [];
  constructor(
    private readonly responses: Record<string, unknown>,
    private readonly throwKey: string | null = null,
  ) {}
  async run(args: string[]): Promise<AwsCommandResult> {
    this.calls.push([...args]);
    const key = args.slice(0, 2).join(" ");
    if (key === this.throwKey) throw new Error("scripted runner exception");
    const value = this.responses[key];
    if (value === undefined) {
      return { ok: false, exitCode: 2, stdout: "", stderr: "unexpected command", reason: "UNEXPECTED_COMMAND" };
    }
    return {
      ok: true, exitCode: 0, stdout: JSON.stringify(value), stderr: "", reason: null,
    };
  }
}

async function main(): Promise<void> {
  const expectedCommands = [
    "sts get-caller-identity",
    "ecs describe-clusters",
    "ecs describe-services",
    "ecs list-tasks",
    "ecs describe-tasks",
    "ecs describe-task-definition",
    "elbv2 describe-load-balancers",
    "elbv2 describe-listeners",
    "elbv2 describe-rules",
    "elbv2 describe-target-groups",
    "elbv2 describe-target-health",
  ];

  const successRunner = new FakeRunner(fixture());
  const success = await new AwsEcsIdentityResolver(successRunner).resolve(input());
  check(success.status === "VERIFIED", "Complete scripted ECS and ALB evidence verifies.");
  check(success.providerDeploymentId === deploymentId, "Provider deployment ID is the AWS ECS deployment ID.");
  check(Array.isArray(success.evidence.tasks) && success.evidence.tasks.length === 1, "Verified evidence reports the observed running task identities.");
  check(successRunner.calls.map(x => x.slice(0, 2).join(" ")).join("|") === expectedCommands.join("|"), "Resolver issues the expected read-only AWS inspection sequence.");
  check(successRunner.calls.every(x => x.includes("--no-cli-pager") && x.includes("--output") && x.includes("json")), "Every AWS inspection uses explicit JSON output and disables the CLI pager.");
  check(successRunner.calls.every(x => !/(^|-) (modify|delete|create|register|deregister|set|update)-/i.test(x.join(" "))), "Resolver makes no AWS mutation calls.");

  const stsResponses = fixture();
  stsResponses["sts get-caller-identity"] = { Account: "999999999999" };
  const sts = await new AwsEcsIdentityResolver(new FakeRunner(stsResponses)).resolve(input());
  check(sts.status === "BLOCKED" && sts.reason === "AWS_STS_ACCOUNT_MISMATCH", "Unexpected STS account fails closed.");

  const badRuleResponses = fixture();
  badRuleResponses["elbv2 describe-rules"] = {
    Rules: [{ RuleArn: ruleArn, IsDefault: false, Actions: [{ Type: "forward", TargetGroupArn: "wrong-target-group" }] }],
  };
  const badRule = await new AwsEcsIdentityResolver(new FakeRunner(badRuleResponses)).resolve(input());
  check(badRule.status === "BLOCKED" && badRule.reason === "ELB_RULE_TARGET_GROUP_FORWARD_MISMATCH", "Listener rule forwarding to another target group is rejected.");

  const unhealthyResponses = fixture();
  unhealthyResponses["elbv2 describe-target-health"] = {
    TargetHealthDescriptions: [{ Target: { Id: privateIp, Port: 8080 }, TargetHealth: { State: "unhealthy" } }],
  };
  const unhealthy = await new AwsEcsIdentityResolver(new FakeRunner(unhealthyResponses)).resolve(input());
  check(unhealthy.status === "BLOCKED" && unhealthy.reason === "ELB_TARGET_HEALTH_NOT_VERIFIED", "Unhealthy registered target is rejected.");

  const duplicateResponses = fixture();
  duplicateResponses["elbv2 describe-target-health"] = {
    TargetHealthDescriptions: [
      { Target: { Id: privateIp, Port: 8080 }, TargetHealth: { State: "healthy" } },
      { Target: { Id: privateIp, Port: 8080 }, TargetHealth: { State: "healthy" } },
    ],
  };
  const duplicate = await new AwsEcsIdentityResolver(new FakeRunner(duplicateResponses)).resolve(input());
  check(duplicate.status === "BLOCKED" && duplicate.reason === "ELB_TARGET_COUNT_MISMATCH", "Duplicate target registrations cannot verify.");

  const detachedResponses = fixture();
  const detachedTask = detachedResponses["ecs describe-tasks"] as { tasks: Array<{ attachments: Array<{ status: string }> }> };
  detachedTask.tasks[0].attachments[0].status = "DETACHED";
  const detached = await new AwsEcsIdentityResolver(new FakeRunner(detachedResponses)).resolve(input());
  check(detached.status === "BLOCKED" && detached.reason === "ECS_TASK_NETWORK_TARGET_NOT_VERIFIABLE", "Detached ENI cannot establish task target identity.");

  const invalidIpResponses = fixture();
  const invalidIpTask = invalidIpResponses["ecs describe-tasks"] as { tasks: Array<{ attachments: Array<{ details: Array<{ value: string }> }> }> };
  invalidIpTask.tasks[0].attachments[0].details[0].value = "999.999.999.999";
  const invalidIp = await new AwsEcsIdentityResolver(new FakeRunner(invalidIpResponses)).resolve(input());
  check(invalidIp.status === "BLOCKED" && invalidIp.reason === "ECS_TASK_NETWORK_TARGET_NOT_VERIFIABLE", "Malformed IPv4 address is rejected.");

  const throwing = await new AwsEcsIdentityResolver(new FakeRunner(fixture(), "sts get-caller-identity")).resolve(input());
  check(throwing.status === "BLOCKED" && throwing.reason === "AWS_CLI_RUNNER_EXCEPTION", "Rejected runner promise is converted to a BLOCKED result.");

  const malformed = fixture();
  malformed["sts get-caller-identity"] = "not-json";
  const malformedRunner = new FakeRunner(malformed);
  const malformedResult = await new AwsEcsIdentityResolver(malformedRunner).resolve(input());
  check(malformedResult.status === "BLOCKED" && malformedResult.reason === "AWS_RESPONSE_INVALID_JSON", "Malformed AWS JSON response fails closed.");

  console.log("PHASE310_AWS_ECS_IDENTITY_RESOLVER: PASS");
}

main().catch(error => {
  console.error(error);
  throw error;
});