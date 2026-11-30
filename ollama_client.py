import json

import httpx

from decision_models import (
    AgentDecision,
    AgentState,
    build_decision_schema,
    validate_decision,
)
from settings import settings
from trade_memory import get_recent_trade_decisions

REQUEST_TIMEOUT = httpx.Timeout(120.0, connect=5.0)
MAX_DECISION_ATTEMPTS = 2


class OllamaError(Exception):
    def __init__(self, status_code: int, detail: str) -> None:
        self.status_code = status_code
        self.detail = detail
        super().__init__(detail)


def build_messages(user_text: str) -> list[dict[str, str]]:
    messages: list[dict[str, str]] = []
    prompt = settings.ollama.system_prompt.strip()
    if prompt:
        messages.append({"role": "system", "content": prompt})
    messages.append({"role": "user", "content": user_text})
    return messages


async def resolve_model(client: httpx.AsyncClient, requested: str | None) -> str:
    if requested:
        return requested
    if settings.ollama.model:
        return settings.ollama.model

    tags = await client.get(f"{settings.ollama.url}/api/tags")
    tags.raise_for_status()
    models = tags.json().get("models") or []
    if not models:
        raise OllamaError(503, "No Ollama models found. Set ollama.model in config.yml.")
    return models[0]["name"]


async def request_chat(
    user_text: str,
    model: str | None = None,
    response_format: dict[str, object] | None = None,
    options: dict[str, object] | None = None,
) -> tuple[str, str]:
    """Send a chat request and return the selected model and response content."""
    try:
        async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT) as client:
            chosen = await resolve_model(client, model)
            body: dict[str, object] = {
                "model": chosen,
                "messages": build_messages(user_text),
                "stream": False,
            }
            if response_format:
                body["format"] = response_format
            if options:
                body["options"] = options
            response = await client.post(
                f"{settings.ollama.url}/api/chat",
                json=body,
            )
    except httpx.ConnectError as exc:
        raise OllamaError(
            503,
            f"Could not reach Ollama at {settings.ollama.url}. Is `ollama serve` running?",
        ) from exc
    except httpx.HTTPError as exc:
        raise OllamaError(502, f"Ollama request failed: {exc}") from exc

    if response.status_code >= 400:
        raise OllamaError(502, f"Ollama returned {response.status_code}: {response.text}")

    payload = response.json()
    reply = (payload.get("message") or {}).get("content")
    if not reply:
        raise OllamaError(502, f"Unexpected Ollama response: {payload}")

    return payload.get("model", chosen), reply


async def complete(user_text: str, model: str | None = None) -> tuple[str, str]:
    """Send one free-form user message to Ollama."""
    return await request_chat(user_text, model)


async def decide(state: AgentState, model: str | None = None) -> tuple[str, AgentDecision]:
    """Ask Ollama to choose an action for the supplied agent state."""
    decision_schema = build_decision_schema(state)
    prompt = (
        "Choose the best action for this agent from the actions allowed "
        "by the provided JSON schema. Return only valid JSON. "
        "Use wait if no useful action is feasible.\n\n"
        "Trade and gift rules:\n"
        "- offered_quantity must be positive.\n"
        "- requested_quantity must be zero or positive.\n"
        "- A positive requested_quantity means barter: the proposer "
        "gives the offered goods and receives the requested goods.\n"
        "- requested_quantity of zero means a gift: the proposer "
        "gives the offered goods and receives nothing in return.\n"
        "- When proposing a gift, set requested_quantity to 0 and "
        "requested_item_id to the same value as offered_item_id. "
        "That item ID is only a placeholder, not a payment.\n"
        "- You may propose a gift if it suits your goals and situation; "
        "you are not required to give gifts.\n"
        "- Recipients independently choose whether to accept or reject "
        "both barter offers and gifts.\n"
        "- Reasons are display-only. Unreal validates and executes "
        "gameplay actions.\n\n"
        f"Agent state:\n{state.model_dump_json(indent=2)}"
    )

    trade_history = get_recent_trade_decisions(state.agent_id)
    if trade_history:
        prompt += (
            "\n\nRecent trade-response history for this NPC (advisory context only; "
            "the current state and offer are authoritative):\n"
            f"{json.dumps(trade_history, indent=2)}"
        )
    
    incoming_offers = [
        offer
        for offer in state.pending_offers
        if offer.recipient_id == state.agent_id
        and offer.initiator_id != state.agent_id
    ]

    if incoming_offers:
        recipient_views = []

        for offer in incoming_offers:
            is_gift = offer.requested_quantity == 0

            recipient_views.append(
                {
                    "offer_id": offer.offer_id,
                    "from_agent": offer.initiator_id,
                    "type": "gift" if is_gift else "barter",
                    "you_receive": {
                        "item_id": offer.offered_item_id,
                        "quantity": offer.offered_quantity,
                    },
                    "you_give": (
                        []
                        if is_gift
                        else [
                            {
                                "item_id": offer.requested_item_id,
                                "quantity": offer.requested_quantity,
                            }
                        ]
                    ),
                    "payment_required": not is_gift,
                    "recipient_summary": (
                        f"You receive {offer.offered_quantity} "
                        f"{offer.offered_item_id}. "
                        "You give NOTHING. This is a gift."
                        if is_gift
                        else (
                            f"You receive {offer.offered_quantity} "
                            f"{offer.offered_item_id}. "
                            f"You must give {offer.requested_quantity} "
                            f"{offer.requested_item_id}. "
                            "This is barter, NOT a gift."
                        )
                    ),
                }
            )

        prompt += (
            "\n\nIncoming offers, from YOUR recipient perspective:\n"
            f"{json.dumps(recipient_views, indent=2)}\n\n"
            "Response rules:\n"
            "- you_receive lists the goods you would receive.\n"
            "- you_give lists the goods you would pay. An empty list "
            "means you pay NOTHING: this is a gift.\n"
            "- For gifts, ignore requested_item_id in the original "
            "offer. It is only a placeholder, not additional goods "
            "received or payment owed.\n"
            "- Decide independently whether to accept or reject based "
            "on your needs, inventory, goals, and relevant memories. "
            "A gift does not require automatic acceptance.\n"
            "- Write a brief, natural in-character reason, as if "
            "speaking to the other trader. Do not use a fixed template. "
            "You do not need to repeat the items or quantities.\n"
            "- If you mention goods, distinguish what you receive "
            "from what you give. Do not invent extra goods, debts, "
            "or future obligations.\n"
            "- Past dealings may influence your decision but do not "
            "dictate it. Past accepted decisions do not prove that "
            "an exchange completed.\n"
            "- Use respond_to_trade with the exact offer_id and a JSON "
            "boolean accept: true to accept, false to reject.\n"
            "- Do not propose a replacement trade. Use wait only if "
            "you cannot make a valid decision.\n"
            "- Your reason is display-only; Unreal executes the "
            "accepted transfer."
            "- Only describe an offer as a gift, free, or requiring "
            "nothing in return when payment_required is false. "
            "If payment_required is true, accepting requires you to "
            "pay the listed goods, even if you consider it generous.\n"
        )
        
    if not incoming_offers:
        prompt += (
            "\n\nDialogue style when proposing an offer:\n"
            "- Write the reason as a short, natural line spoken "
            "directly to the other NPC, not as an explanation "
            "to an observer.\n"
            "- Use your own voice. Avoid transaction reports, "
            "formal analysis, and fixed templates.\n"
            "- Benefit can include helping another agent, not only "
            "receiving goods immediately.\n"
            "- Consider a small gift when you have spare stock and "
            "another agent has a plausible use for it, especially "
            "when they lack that item. Missing an item alone does "
            "not prove they need it.\n"
            "- Balance generosity against your own supplies and "
            "goals. Barter or wait may still be better choices.\n"
            "- A gift has requested_quantity set to 0. A positive "
            "requested_quantity is barter, even if generous.\n"
            "- For barter, make it clear what you are offering "
            "and what you want in return, using conversational "
            "language rather than field names.\n"
            "- You may briefly explain your motivation when it "
            "fits your current situation, but do not invent "
            "past events or relationships.\n"
            "- Keep the dialogue consistent with the exact items "
            "and quantities in your structured action.\n"
            "- This is an offer, not a completed exchange. "
            "Do not speak as though the recipient already accepted.\n"
            "- These dialogue instructions do not require you "
            "to propose an offer; wait remains allowed."
        )

    last_error: ValueError | None = None
    for _ in range(MAX_DECISION_ATTEMPTS):
        chosen, content = await request_chat(
            prompt,
            model,
            response_format=decision_schema,
            options={"temperature": 0.5},
        )
        try:
            decision = AgentDecision.model_validate_json(content)
            validate_decision(decision, state)
            return chosen, decision
        except ValueError as exc:
            last_error = exc
            prompt += (
                "\n\nYour previous response was invalid. Correct it using only the allowed "
                f"schema values. Validation error: {exc}"
            )

    raise OllamaError(
        502,
        f"Ollama failed to return a valid feasible decision after "
        f"{MAX_DECISION_ATTEMPTS} attempts: {last_error}",
    )
