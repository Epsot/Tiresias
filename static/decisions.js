const historyElement = document.getElementById("history");
const emptyState = document.getElementById("empty-state");
const connectionDot = document.getElementById("connection-dot");
const connectionLabel = document.getElementById("connection-label");
const agentList = document.getElementById("agent-list");
const selectedInventory = document.getElementById("selected-inventory");
const inventoryLive = document.getElementById("inventory-live");

let loading = false;
let renderedSignature = null;
let selectedAgentId = null;

function renderMessage(label, text, direction) {
  const message = document.createElement("section");
  message.className = `message message-${direction}`;

  const heading = document.createElement("h3");
  heading.textContent = label;

  const body = document.createElement("p");
  body.className = "message-text";
  body.textContent = text;

  message.append(heading, body);
  return message;
}

function findIncomingOffer(request, action) {
  const offers = Array.isArray(request?.pending_offers)
    ? request.pending_offers
    : [];
  const incoming = offers.filter(
    (offer) =>
      offer.recipient_id === request.agent_id &&
      offer.initiator_id !== request.agent_id,
  );
  return incoming.find((offer) => offer.offer_id === action?.offer_id) ?? incoming[0];
}

function proposalMatchesOffer(proposalEntry, responseEntry, offer) {
  const proposal = proposalEntry.response?.action;
  return (
    proposal?.action === "propose_trade" &&
    proposalEntry.id < responseEntry.id &&
    proposalEntry.request?.agent_id === offer.initiator_id &&
    proposal.partner_id === responseEntry.request?.agent_id &&
    proposal.offered_item_id === offer.offered_item_id &&
    proposal.offered_quantity === offer.offered_quantity &&
    proposal.requested_item_id === offer.requested_item_id &&
    proposal.requested_quantity === offer.requested_quantity
  );
}

function pairProposalsWithResponses(entries) {
  const pairedProposals = new Map();
  const consumedProposals = new Set();

  for (const responseEntry of entries) {
    const action = responseEntry.response?.action;
    if (action?.action !== "respond_to_trade") {
      continue;
    }

    const offer = findIncomingOffer(responseEntry.request, action);
    if (!offer) {
      continue;
    }

    const proposalEntry = entries.find(
      (candidate) =>
        !consumedProposals.has(candidate.id) &&
        proposalMatchesOffer(candidate, responseEntry, offer),
    );
    if (proposalEntry) {
      pairedProposals.set(responseEntry.id, proposalEntry);
      consumedProposals.add(proposalEntry.id);
    }
  }

  return { pairedProposals, consumedProposals };
}

function formatOffer(offer) {
  const offerText =
    `I'll give you ${offer.offered_quantity} ${offer.offered_item_id}`;
  if (offer.requested_quantity === 0) {
    return `${offerText}.`;
  }
  return (
    `${offerText} in exchange for ${offer.requested_quantity} ` +
    `${offer.requested_item_id}.`
  );
}

function formatResponse(response, request) {
  const action = response?.action;
  if (!action || typeof action !== "object") {
    return {
      label: request?.agent_id || "Tiresias",
      text: response?.detail || "No response was returned.",
    };
  }

  const reason = action.reason || "";
  switch (action.action) {
    case "respond_to_trade":
      return {
        label: request?.agent_id || "NPC",
        text: `${action.accept ? "I accept." : "I'll pass."} ${reason}`.trim(),
      };
    case "propose_trade": {
      const offer = {
        offered_item_id: action.offered_item_id,
        offered_quantity: action.offered_quantity,
        requested_item_id: action.requested_item_id,
        requested_quantity: action.requested_quantity,
      };
      return {
        label: request?.agent_id || "NPC",
        text: `${formatOffer(offer)} ${reason}`.trim(),
      };
    }
    case "wait":
      return {
        label: request?.agent_id || "NPC",
        text: `I'll wait. ${reason}`.trim(),
      };
    default:
      return {
        label: request?.agent_id || "NPC",
        text: reason || "No response text was provided.",
      };
  }
}

function renderExchange(entry, conversationNumber, proposalEntry = null) {
  const exchange = document.createElement("article");
  const successful = entry.status_code >= 200 && entry.status_code < 300;
  exchange.className = `exchange ${successful ? "exchange-success" : "exchange-error"}`;

  const header = document.createElement("header");
  header.className = "exchange-header";

  const title = document.createElement("h2");
  title.textContent = `Conversation #${conversationNumber}`;

  const metadata = document.createElement("div");
  metadata.className = "exchange-meta";

  const time = document.createElement("time");
  const timestamp = new Date(entry.timestamp);
  time.dateTime = entry.timestamp;
  time.textContent = Number.isNaN(timestamp.getTime())
    ? entry.timestamp
    : timestamp.toLocaleString();

  const status = document.createElement("span");
  status.className = `status ${successful ? "status-success" : "status-error"}`;
  status.textContent = String(entry.status_code);

  metadata.append(time, status);
  header.append(title, metadata);

  const messages = document.createElement("div");
  messages.className = "messages";
  const action = entry.response?.action;
  const incomingOffer = findIncomingOffer(entry.request, action);
  if (proposalEntry) {
    const proposal = formatResponse(
      proposalEntry.response,
      proposalEntry.request,
    );
    messages.append(renderMessage(proposal.label, proposal.text, "request"));
  } else if (incomingOffer) {
    messages.append(
      renderMessage(
        incomingOffer.initiator_id,
        formatOffer(incomingOffer),
        "request",
      ),
    );
  }
  const reply = formatResponse(entry.response, entry.request);
  messages.append(renderMessage(reply.label, reply.text, "response"));

  exchange.append(header, messages);
  return exchange;
}

function getLatestInventories(entries) {
  const inventories = new Map();
  for (const entry of entries) {
    const request = entry.request;
    if (!request || typeof request.agent_id !== "string") {
      continue;
    }

    if (!inventories.has(request.agent_id) && Array.isArray(request.inventory)) {
      inventories.set(request.agent_id, {
        items: request.inventory,
        entryId: entry.id,
      });
    }

    for (const agent of request.known_agents ?? []) {
      if (
        typeof agent?.id === "string" &&
        Array.isArray(agent.inventory) &&
        !inventories.has(agent.id)
      ) {
        inventories.set(agent.id, {
          items: agent.inventory,
          entryId: entry.id,
        });
      }
    }
  }
  return inventories;
}

function renderInventories(entries) {
  const inventories = getLatestInventories(entries);
  const agentIds = [...inventories.keys()].sort((first, second) =>
    first.localeCompare(second),
  );
  agentList.replaceChildren();

  if (agentIds.length === 0) {
    const empty = document.createElement("p");
    empty.className = "inventory-empty";
    empty.textContent = "NPC inventories will appear when decision data arrives.";
    agentList.append(empty);
    selectedInventory.replaceChildren();
    const heading = document.createElement("h3");
    heading.textContent = "No inventory data";
    const message = document.createElement("p");
    message.textContent = "Waiting for the first NPC decision.";
    selectedInventory.append(heading, message);
    inventoryLive.textContent = "Waiting";
    return;
  }

  if (!inventories.has(selectedAgentId)) {
    selectedAgentId = agentIds[0];
  }

  for (const agentId of agentIds) {
    const button = document.createElement("button");
    button.className = "agent-button";
    button.type = "button";
    button.textContent = agentId;
    button.setAttribute("aria-pressed", String(agentId === selectedAgentId));
    button.addEventListener("click", () => {
      selectedAgentId = agentId;
      renderInventories(entries);
    });
    agentList.append(button);
  }

  const selected = inventories.get(selectedAgentId);
  selectedInventory.replaceChildren();
  const heading = document.createElement("h3");
  heading.textContent = selectedAgentId;
  const updated = document.createElement("p");
  updated.className = "inventory-updated";
  updated.textContent = "Latest reported inventory";
  selectedInventory.append(heading, updated);

  if (selected.items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "inventory-empty";
    empty.textContent = "Inventory is empty.";
    selectedInventory.append(empty);
  } else {
    const items = document.createElement("ul");
    items.className = "inventory-items";
    for (const item of selected.items) {
      const row = document.createElement("li");
      const itemName = document.createElement("span");
      itemName.className = "inventory-item-name";
      const icon = document.createElement("span");
      icon.className = "inventory-item-icon";
      icon.setAttribute("aria-hidden", "true");
      icon.textContent = getItemEmoji(item.item_id);
      const name = document.createElement("span");
      name.textContent = item.item_id;
      itemName.append(icon, name);
      const quantity = document.createElement("span");
      quantity.className = "inventory-quantity";
      quantity.textContent = String(item.quantity);
      row.append(itemName, quantity);
      items.append(row);
    }
    selectedInventory.append(items);
  }
  inventoryLive.textContent = "Live";
}

function getItemEmoji(itemId) {
  const item = itemId.toLowerCase().replace(/[^a-z0-9]/g, "");
  const knownItems = {
    rice: "🍚",
    cannedbeans: "🥫",
    driedmeat: "🥩",
    apple: "🍎",
    apples: "🍎",
    crackers: "🥨",
    bottledwater: "🥤",
    fruitjuice: "🧃",
    tea: "🍵",
    canopener: "🥫",
    pocketknife: "🔪",
    matches: "🔥",
    soap: "🧼",
    toiletpaper: "🧻",
    blanket: "🛏️",
    playingcards: "🃏",
    novel: "📖",
    cannedsoup: "🥫",
    proteinbar: "🍫",
    driedfruit: "🍇",
    oatmeal: "🥣",
    chocolate: "🍫",
    sportsdrink: "🥤",
    coffee: "☕",
    scissors: "✂️",
    flashlight: "🔦",
    batteries: "🔋",
    battery: "🔋",
    bandage: "🩹",
    antiseptic: "🧴",
    toothpaste: "🪥",
    puzzlebook: "🧩",
    boardgame: "🎲",
    cannedfish: "🐟",
    peanutbutter: "🥜",
    instantnoodles: "🍜",
    nuts: "🥜",
    biscuits: "🍪",
    soda: "🥤",
    hotchocolate: "☕",
    hammer: "🔨",
    screwdriver: "🪛",
    rope: "🪢",
    ducttape: "🧰",
    workgloves: "🧤",
    trashbags: "🗑️",
    diceset: "🎲",
    comicbook: "💥",
  };
  if (knownItems[item]) return knownItems[item];
  if (/water/.test(item)) return "🥤";
  if (/juice/.test(item)) return "🧃";
  if (/tea/.test(item)) return "🍵";
  if (/coffee|espresso/.test(item)) return "☕";
  if (/soda|drink|beverage/.test(item)) return "🥤";
  if (/battery|powercell/.test(item)) return "🔋";
  if (/rice|grain/.test(item)) return "🍚";
  if (/soup|canned/.test(item)) return "🥫";
  if (/meat|steak|jerky/.test(item)) return "🥩";
  if (/fish|seafood/.test(item)) return "🐟";
  if (/fruit|apple|berry/.test(item)) return "🍎";
  if (/chocolate|cocoa|proteinbar/.test(item)) return "🍫";
  if (/noodle|pasta|ramen/.test(item)) return "🍜";
  if (/nut|peanut/.test(item)) return "🥜";
  if (/cracker|biscuit|cookie/.test(item)) return "🍪";
  if (/food|meal|bread|vegetable|ration|oat/.test(item)) return "🥣";
  if (/bandage|medical|medicine|firstaid/.test(item)) return "🩹";
  if (/antiseptic|sanitizer/.test(item)) return "🧴";
  if (/toothpaste/.test(item)) return "🪥";
  if (/soap/.test(item)) return "🧼";
  if (/paper|tissue/.test(item)) return "🧻";
  if (/flashlight|torch/.test(item)) return "🔦";
  if (/match/.test(item)) return "🔥";
  if (/knife|blade/.test(item)) return "🔪";
  if (/scissor/.test(item)) return "✂️";
  if (/hammer/.test(item)) return "🔨";
  if (/screwdriver/.test(item)) return "🪛";
  if (/tool|wrench|pickaxe|axe/.test(item)) return "🛠️";
  if (/rope/.test(item)) return "🪢";
  if (/glove/.test(item)) return "🧤";
  if (/blanket|bedroll/.test(item)) return "🛏️";
  if (/card/.test(item)) return "🃏";
  if (/dice|boardgame|game/.test(item)) return "🎲";
  if (/book|novel/.test(item)) return "📖";
  if (/comic/.test(item)) return "💥";
  if (/wood|log|timber|plank/.test(item)) return "🪵";
  if (/stone|rock|ore|mineral/.test(item)) return "🪨";
  if (/cloth|fabric|shirt|clothing|armor|armour/.test(item)) return "👕";
  if (/fuel|gas|oil|coal/.test(item)) return "🛢️";
  if (/key/.test(item)) return "🔑";
  if (/map/.test(item)) return "🗺️";
  return "📦";
}

function showConnection(connected) {
  connectionDot.classList.toggle("offline", !connected);
  connectionLabel.textContent = connected ? "Live" : "Connection lost";
}

function showLoadError(error) {
  renderedSignature = null;
  historyElement.replaceChildren();
  const card = document.createElement("div");
  card.className = "state-card state-error";
  const heading = document.createElement("h2");
  heading.textContent = "Could not load conversations";
  const message = document.createElement("p");
  message.textContent = error instanceof Error ? error.message : String(error);
  card.append(heading, message);
  historyElement.append(card);
}

async function loadHistory() {
  if (loading) {
    return;
  }
  loading = true;

  try {
    const response = await fetch("/decision-history", { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`History endpoint returned ${response.status}`);
    }

    const entries = await response.json();
    if (!Array.isArray(entries)) {
      throw new Error("History endpoint returned an unexpected response");
    }

    showConnection(true);
    renderInventories(entries);
    const signature = entries.map((entry) => `${entry.id}:${entry.status_code}`).join(",");
    if (signature === renderedSignature) {
      return;
    }
    renderedSignature = signature;
    historyElement.replaceChildren();

    if (entries.length === 0) {
      historyElement.append(emptyState.content.cloneNode(true));
    } else {
      const { pairedProposals, consumedProposals } =
        pairProposalsWithResponses(entries);
      const fragment = document.createDocumentFragment();
      let conversationNumber = entries.length - consumedProposals.size;
      entries.forEach((entry) => {
        if (!consumedProposals.has(entry.id)) {
          fragment.append(
            renderExchange(
              entry,
              conversationNumber,
              pairedProposals.get(entry.id) ?? null,
            ),
          );
          conversationNumber -= 1;
        }
      });
      historyElement.append(fragment);
    }
  } catch (error) {
    showConnection(false);
    if (!historyElement.querySelector(".exchange")) {
      showLoadError(error);
    }
  } finally {
    historyElement.setAttribute("aria-busy", "false");
    loading = false;
  }
}

loadHistory();
window.setInterval(loadHistory, 2000);
