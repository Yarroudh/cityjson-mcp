# Datum

Datum is the browser application included with CityJSON MCP. It lets a user import a CityJSON file, discuss its contents with a language model, run the 40 MCP tools, inspect the current result in three dimensions, and download source or derived datasets.

The Explore dialog and 3D viewer work without a language model. Chat requires a model with tool support. Datum supports Ollama, OpenRouter, OpenAI compatible services, and Anthropic.

## Interface overview

Datum has three main areas:

1. The sidebar contains conversations, model selection, downloads, deletion controls, and CityJSON import.
2. The conversation area contains dataset summaries, messages, tool activity, suggestions, and the prompt composer.
3. The viewer appears beside the conversation when requested and displays the current dataset state.

The interface supports light and dark themes. Conversation state is restored in the same browser for up to eight hours.

## Import a CityJSON file

![Datum import screen](assets/datum-import.png)

Drag one or more JSON files onto the import area, click the import area, or use the Import CityJSON button. Datum processes each selected file as a separate conversation.

The import sequence is:

1. The browser streams the file to the Datum upload endpoint.
2. Datum stores it in the configured MCP input inbox with a generated storage name.
3. Datum calls `cityjson_import` through the MCP gateway.
4. The MCP server parses the file and registers an immutable dataset handle.
5. Datum creates a conversation and displays a local summary before the first model request.

Only JSON files are accepted by the browser interface. The upload count and size are controlled by `CHAT_MAX_UPLOAD_FILES` and `CHAT_MAX_UPLOAD_BYTES`.

Datum uploads files directly through its browser interface. The separate [MCP Apps upload panel](CityJSON-MCP-Tools#cityjson_upload) is for Claude Desktop and other compatible MCP clients.

## Explore a dataset without chat

Import a file and select **Explore** in the header. Each action uses the current dataset. Closing the dialog cancels a pending Explorer operation.

| Section | What you can do |
|---|---|
| Objects | Filter by part of an ID, object type, LoD, attribute value and bounding box. Expand an ID for its attributes or select **View** to focus it in 3D. |
| Statistics | See counts by type, LoD and geometry, coordinate bounds, missing and null values, and numeric ranges and means across all matching objects. |
| Validate | Run both validators, inspect separate verdicts and jump to affected objects. Open invalid geometry as a separate subset when the validator provides usable IDs. |
| Versions | Trace parent files, download an earlier version or compare against an ancestor or another open file. |
| Export | Prepare and download CityJSONSeq, OBJ, GLB, STL, B3DM or CityGML files. |

Apply a filter in **Objects** or **Statistics** to enable **Open subset**. This creates a separate conversation for all matching object families, including matches beyond the visible page. The source conversation stays available. Validation, version comparison and export operate on the whole active file. Open a subset first to apply them to the selection.

A number such as `2020` matches a numeric attribute. Enter `"2020"` to match a string. Bounding boxes use the dataset CRS. Choose **Include child geometry** to find parents whose spatial extent comes from descendants.

## Conversation workspace

![Datum conversation workspace](assets/datum-conversation.png)

Each imported file creates a conversation card. The card shows the file name, CityObject count, import time, download control, and deletion control.

The initial assistant card is generated from the import result. It includes file size, CityJSON version, CityObject and vertex counts, levels of detail, coordinate reference system, object types, and attribute names. This first summary does not require a model call.

The prompt area contains:

* The active model selector.
* The CityJSON MCP tool selector and current tool count.
* Suggested questions based on the current conversation state.
* The message field and send control.

Suggested questions are shortcuts. Selecting one places the prompt in the composer, where it can be reviewed or changed before sending.

### What happens during a message

1. Datum sends the user message, browser client identifier, conversation identifier, and current dataset handle to the server.
2. The server restores the matching conversation history and attaches the active dataset context.
3. The selected language model receives the 40 MCP tool schemas.
4. The model can call one or more tools over several rounds.
5. Datum streams status updates, text, tool starts, progress, and tool completion events to the browser.
6. If a transformation returns a new CityJSON file, that file becomes the current conversation state.
7. The final answer and available downloads are stored with the browser conversation.

Only one response can run at a time for a conversation. A running response can be cancelled. Messages can be copied, and earlier user questions can be retried from their saved server checkpoint while that checkpoint exists.

## Tool catalog

![Datum tool catalog](assets/datum-tools.png)

Open the CityJSON MCP selector to see all available actions. The header reports backend readiness. A complete installation reports five available external backends.

Search the catalog by name, description or category. Each row shows the exact MCP tool name and a short description. Selecting a row opens its parameter documentation. Opening the catalog does not execute a tool. Run actions directly in Explore or through chat.

For complete behavior and workflow information, see the [CityJSON MCP tools reference](CityJSON-MCP-Tools).

## Tool details

![Datum tool details dialog](assets/datum-tool-details.png)

The tool details dialog is generated from the MCP input schema. It shows:

* The exact tool name.
* The server description.
* Every top level parameter.
* Whether a parameter is required.
* The schema type, description, and default value when available.

This dialog is a quick reference for the schema exposed to the model. The dedicated tools page adds implementation details, backend behavior, return values, and workflow guidance.

## Three dimensional viewer

![Datum CityJSON viewer](assets/datum-viewer.png)

Choose View model to open the current dataset beside the conversation. Datum streams the current CityJSON file to the browser, which parses the full model and renders it with Three.js. The viewer reports how many objects have visible geometry out of the total in the file. Switching datasets cancels a pending viewer request.

The viewer supports:

* Orbit with pointer drag.
* Zoom with the scroll wheel.
* Pan with the secondary pointer button.
* Fit the visible geometry in view and filter by type and LoD without modifying the dataset.
* Inspect points, lines, surfaces and solids. Geometry templates are not expanded.
* Zoom to a selection or choose **Ask about object** to insert its ID into the chat draft.
* Select a CityObject.
* Switch to semantic surface selection.
* Inspect object type, geometry type, level of detail, attributes, relationships, and semantic surface values.
* View rendered object, triangle, and vertex counts.

Object mode colors geometry by CityObject type. Semantic surface mode uses the semantic surface information stored in each geometry. The viewer reads the current derived dataset, not always the originally imported file.

Large datasets require more browser memory and graphics processing time. If a source dataset handle expired after a server restart, Datum attempts to restore it from the stored inbox file. A derived dataset must be recreated when its workspace state is no longer available.

## Model management

![Datum model menu](assets/datum-models.png)

The model menu lists the default model and additional models added through the interface. The active entry has a check mark. User entries can be selected, edited, or deleted. Deleting an entry removes its Datum configuration. It does not delete a model stored by Ollama.

Changing the active model clears the matching server conversation sessions. This prevents conversation history created for one provider and model from being reused with a different one. Browser messages remain visible.

### Add or edit a model

![Datum add model dialog](assets/datum-add-model.png)

The model dialog supports four provider choices:

| Provider | API format | Notes |
|---|---|---|
| Ollama | OpenAI Chat Completions compatible | Local service. API key is not required. Installed models can be discovered, and a bundled model can be pulled when Ollama is enabled. |
| OpenRouter | OpenAI Chat Completions compatible | Loads a live catalog filtered for tool support. `openrouter/free` is the recommended free cloud starting point. |
| OpenAI compatible | OpenAI Chat Completions | Accepts OpenAI and other compatible service URLs, model identifiers, and keys. |
| Anthropic | Anthropic Messages | Uses native Anthropic tool use requests and responses. |

Adding or editing a model requires a provider, model identifier, base URL, and an API key when the provider requires one. Datum performs a live tool call test before saving the configuration. This test catches invalid credentials, incompatible endpoints, and models that return text instead of the required tool call.

Ollama and OpenRouter support model discovery. Ollama discovery reads the local model library. OpenRouter discovery loads the current tool capable catalog and places `openrouter/free` first.

The error shown in the screenshot demonstrates connection feedback. Datum does not save an Ollama profile when it cannot reach the configured service.

### Model configuration lifetime

The model configured in `.env` is the default. Additional model profiles are stored only in Datum server memory. They expire after eight hours of inactivity and disappear when the server restarts.

API keys are never returned in the public model configuration sent to the browser. Editing a profile can preserve the existing key by leaving the field empty. Model credentials are removed from the environment passed to the MCP child process, so CityJSON tools do not receive them.

## Downloads and derived datasets

The conversation card shows the current dataset and object count. Once a transformation creates a derived dataset, separate download controls let you retrieve the original upload or the current result. A suggested download filename leaves the active dataset unchanged.

Exports and conversions attach the generated files directly to the chat. An OBJ export may also include a separate MTL file. Links expire after thirty minutes and are cleared on restart.

Datum never substitutes the original file when a requested transformation did not complete. This prevents a failed subset or conversion request from silently returning the wrong dataset.

## State and persistence

Datum stores up to 25 conversations in browser local storage. The browser cache includes messages, dataset identifiers, conversation metadata, and the active conversation. It expires after eight hours.

The server keeps model conversation history, retry checkpoints, active turns, temporary uploads, user model profiles, and download links in memory. Restarting the server clears this state. Imported and derived datasets remain available according to the configured MCP workspace and its registry.

## Security and privacy

Datum applies several boundaries around browser, model, and tool activity:

* Browser output is sanitized before rendered Markdown is inserted into the page.
* The server applies a restrictive content security policy and blocks framing.
* Uploads receive generated storage names.
* Model keys remain in the server process and are not sent to MCP tools.
* Tool inputs are validated by the MCP server.
* File operations are restricted to allowed roots, the input inbox, and the managed workspace.
* External commands run without a shell and have time and output limits.
* Database passwords remain in the server environment.
* Downloads are served through temporary identifiers rather than arbitrary paths.

The selected language model still receives user prompts and compact tool results. Review the provider data policy before processing confidential data.

## Configuration

The most relevant Datum settings are:

| Variable | Purpose |
|---|---|
| `MODEL_PROVIDER` | Default provider: `ollama`, `openrouter`, `openai`, or `anthropic`. |
| `MODEL_NAME` | Default model identifier. |
| `MODEL_API_KEY` | Default provider credential. |
| `MODEL_BASE_URL` | Default provider API URL. |
| `MODEL_MAX_OUTPUT_TOKENS` | Maximum output tokens for one model response. |
| `MODEL_TEMPERATURE` | Sampling temperature. |
| `OLLAMA_CONTEXT_LENGTH` | Context size for Ollama. |
| `CHAT_HOST` and `CHAT_PORT` | Datum network binding. |
| `CHAT_MAX_UPLOAD_BYTES` | Maximum upload size. |
| `CHAT_MAX_UPLOAD_FILES` | Maximum files in one selection. |
| `CHAT_MAX_TOOL_ROUNDS` | Maximum model and tool rounds for one answer. |
| `CHAT_ALLOW_PARTIAL_BACKENDS` | Allows interface inspection when some external backends are unavailable. |

The full environment reference and provider examples are in the [project README](https://github.com/Yarroudh/cityjson-mcp#quick-start-datum-chat-application).

## Troubleshooting

### Datum does not start

Run `npm run chat` for the Docker workflow. Datum checks the CityJSON backend bundle during startup. Missing backends stop startup unless partial backend mode is explicitly enabled for development inspection.

### A model is rejected

Confirm the provider, exact model identifier, API key, and base URL. The model must complete Datum's live tool call test. A valid key can still receive provider quota, billing, capacity, or rate limit errors.

### Ollama cannot be reached

Confirm that Ollama is running and that the base URL is reachable from the environment where Datum runs. A Docker container normally uses the internal Ollama service URL. Direct host mode normally uses `127.0.0.1`.

### Free OpenRouter calls return an error

Free provider capacity and request quotas can change. Retry later or keep `openrouter/free` selected so OpenRouter can choose another compatible free model. Paid Gemini or DeepSeek services are generally more predictable for demanding workflows.

### A backend is missing

Open the tool catalog and inspect the backend count, or call `cityjson_backend_status`. Docker is the recommended way to obtain the complete backend bundle.

### The viewer cannot load a dataset

Confirm that the conversation still has a valid dataset handle. Imported sources can often be restored from the inbox after a restart. Derived datasets may need to be recreated.

### A download expired

Request the download again. Temporary download identifiers expire after thirty minutes.

## Next steps

* Review all [40 MCP tools](CityJSON-MCP-Tools).
* Read installation and provider examples in the [README](https://github.com/Yarroudh/cityjson-mcp#readme).
* Report problems through the [issue tracker](https://github.com/Yarroudh/cityjson-mcp/issues).
