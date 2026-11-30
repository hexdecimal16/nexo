import type { Agent, AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { SteeringControl } from "./run.ts";

/** Mid-turn steering of one run: queues user messages into the agent and records the ones the model saw. */
export class Steering {
	/** Steered texts in the order they were queued; the agent takes them one at a time between steps. */
	private readonly pending: string[] = [];
	private sawPrompt = false;
	/** User messages steered into the run after its instruction, in the order the model saw them; scoring reads them too. */
	readonly injected: string[] = [];
	private readonly onInjected: (text: string) => void;

	constructor(onInjected: (text: string) => void) {
		this.onInjected = onInjected;
	}

	/** The handle a caller uses to steer `agent`. */
	control(agent: Agent): SteeringControl {
		return {
			steer: (text: string, images?: ImageContent[]) => {
				this.pending.push(text);
				agent.steer({ role: "user", content: [{ type: "text", text }, ...(images ?? [])], timestamp: Date.now() } as AgentMessage);
			},
			clear: () => {
				this.pending.length = 0;
				agent.clearSteeringQueue();
			},
		};
	}

	/** The first user message is the instruction; later ones are steered messages being injected. */
	onAgentEvent(event: AgentEvent): void {
		if (event.type !== "message_start" || event.message.role !== "user") return;
		if (!this.sawPrompt) {
			this.sawPrompt = true;
			return;
		}
		const text = this.pending.shift();
		if (text === undefined) return;
		this.injected.push(text);
		this.onInjected(text);
	}
}
