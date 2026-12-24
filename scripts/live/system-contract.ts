import { challenge, object } from "./recording-contract";

export const endpoint = { type: "string", pattern: "^[0-9a-f]{64}$" };
const optionalEndpoint = { anyOf: [endpoint, { type: "null" }] };
const micGainDb = { type: "number", minimum: -24, maximum: 12 };
const loopback = object({
  kind: { const: "loopback" },
  inputId: endpoint,
  outputId: { ...optionalEndpoint, description: "null 表示不出声，出声时须与输入播放端点不同。" },
  micId: optionalEndpoint,
  micGainDb: { ...micGainDb, multipleOf: 0.5 },
});
const noMic = { micId: { type: "null" }, micGainDb: { const: 0 } };
const route = {
  oneOf: [
    object({ kind: { const: "monitor" }, inputId: endpoint, outputId: endpoint }),
    {
      ...loopback,
      properties: {
        ...loopback.properties,
        takeover: { const: true, description: "仅允许无麦克风、独立输出的 VB-CABLE 普通播放接管，不改通话默认设备。" },
      },
      if: { required: ["takeover"] },
      then: { properties: { outputId: endpoint, ...noMic } },
    },
  ],
};

export const authorizeRequest = { ...object({ challenge, route }), required: ["challenge"] };

export function systemSnapshots(
  snapshot: (fields: Record<string, unknown>) => { properties: Record<string, unknown> },
  fields: { rate: object; periodFrames: object },
  levels: object,
) {
  const monitor = {
    ...fields,
    mode: { const: "monitor" },
    inputId: endpoint,
    inputRate: fields.rate,
    inputChannels: { enum: [1, 2] },
    inputPeriodFrames: fields.periodFrames,
    levels,
  };
  const system = snapshot({
    ...monitor,
    mode: { const: "loopback" },
    outputSuppressed: { type: "boolean" },
    micId: optionalEndpoint,
    micGainDb,
  });
  return [
    snapshot(monitor),
    {
      description: "inputId 为播放端点。运行时校验静默时 inputId 与 outputId 相同，出声时两者不同。",
      if: { required: ["takeover"] },
      then: { properties: { state: { const: "running" }, outputSuppressed: { const: false }, ...noMic } },
      ...system,
      properties: {
        ...system.properties,
        takeover: { const: true, description: "仅在原生监护确认接管成功后返回。" },
      },
    },
  ];
}

export function systemPaths(
  body: (name: "Empty" | "StopRequest") => object,
  response: (description: string, name: "Devices" | "Stopped" | "Authorization") => object,
  failures: (...statuses: number[]) => object,
) {
  return {
    "/api/live/v1/renew": {
      post: {
        description: "仅 GUI 模式中持有当前运行会话且事件连接仍在线的页面可轮换令牌，原令牌立即失效。",
        requestBody: body("Empty"),
        responses: {
          200: response("同一会话的新令牌，有效期 300 秒", "Authorization"),
          ...failures(400, 401, 403, 404, 409, 413, 415, 500),
        },
      },
    },
    "/api/live/v1/sources": {
      post: {
        security: [],
        description: "仅 GUI 模式启用，限同源，无需令牌。",
        requestBody: body("Empty"),
        responses: {
          200: response("设备及格式探测结果", "Devices"),
          ...failures(400, 403, 404, 409, 413, 415, 422, 429, 500, 504),
        },
      },
    },
    "/api/live/v1/stop": {
      post: {
        description: "仅允许同源且已授权的请求停止指定会话和 epoch，禁止自动重发。",
        requestBody: body("StopRequest"),
        responses: {
          200: response("会话已停止", "Stopped"),
          ...failures(400, 401, 403, 404, 409, 413, 415, 422, 429, 500, 504),
        },
      },
    },
  };
}
