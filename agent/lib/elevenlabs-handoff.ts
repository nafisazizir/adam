import { type HandoffCall, handoffBriefing, handoffCondition, maxHandoffSeconds } from "#lib/outbound-call.js";

const transferVariable = "handoff_number";
const briefingVariable = "handoff_briefing";
export const handoffReportTool = "report_live_human";

export function elevenLabsHandoffVariables(call: HandoffCall) {
  const introduction =
    'When a live human answers, give one short introduction, e.g. "Hi, I’m Adam, Nafis’s automated assistant calling about [purpose]. I’ll put Nafis on now."';
  return { [briefingVariable]: handoffBriefing(call, introduction), [transferVariable]: call.ownerNumber };
}

const systemTool = <T extends string, P extends object>(name: T, params: P) => ({
  type: "system",
  name,
  description: "",
  params: { system_tool_type: name, ...params },
});

export function elevenLabsHandoffAgent(settings: {
  readonly progressUrl: string;
  readonly secretId: string;
  readonly webhookId: string;
  readonly voiceId?: string;
}) {
  return {
    name: "Adam outbound handoff",
    conversation_config: {
      conversation: { max_duration_seconds: maxHandoffSeconds },
      turn: { silence_end_call_timeout: -1 },
      ...(settings.voiceId && { tts: { voice_id: settings.voiceId, model_id: "eleven_v4_turbo" } }),
      agent: {
        first_message: "",
        language: "en",
        dynamic_variables: {
          dynamic_variable_placeholders: {
            [briefingVariable]: "End the call unless a call briefing was provided.",
            [transferVariable]: "+12025550100",
          },
        },
        prompt: {
          prompt: `{{${briefingVariable}}}\nUse skip_turn when waiting silently. After the introduction, call ${handoffReportTool} once, then use transfer_to_number.`,
          llm: "gemini-3.5-flash",
          enable_parallel_tool_calls: false,
          built_in_tools: {
            play_keypad_touch_tone: systemTool("play_keypad_touch_tone", { suppress_turn_after_dtmf: true }),
            skip_turn: systemTool("skip_turn", { wait_timeout_secs: -1 }),
            voicemail_detection: systemTool("voicemail_detection", {}),
            end_call: systemTool("end_call", {}),
            transfer_to_number: systemTool("transfer_to_number", {
              enable_client_message: false,
              transfers: [{
                transfer_destination: { type: "phone_dynamic_variable", phone_number: `{{${transferVariable}}}` },
                condition: handoffCondition,
                transfer_type: "conference",
              }],
            }),
          },
          tools: [{
            type: "webhook",
            name: handoffReportTool,
            description: "Report that you reached a live human and are about to attempt the handoff. Never call for IVR, hold or voicemail.",
            execution_mode: "post_tool_speech",
            response_timeout_secs: 5,
            api_schema: {
              url: settings.progressUrl,
              method: "POST",
              request_headers: { "x-calls-secret": { secret_id: settings.secretId } },
              request_body_schema: {
                type: "object",
                required: ["conversation_id", "agent_id", "called_number"],
                properties: {
                  conversation_id: { type: "string", dynamic_variable: "system__conversation_id" },
                  agent_id: { type: "string", dynamic_variable: "system__agent_id" },
                  called_number: { type: "string", dynamic_variable: "system__called_number" },
                },
              },
            },
          }],
        },
      },
    },
    platform_settings: {
      auth: { enable_auth: true },
      workspace_overrides: {
        webhooks: { post_call_webhook_id: settings.webhookId, events: ["transcript", "call_initiation_failure"] },
      },
    },
  };
}
