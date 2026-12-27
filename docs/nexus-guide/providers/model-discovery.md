# Discover provider models

In a provider profile, select **Choose model** to open the model picker, or **Refresh models** to load the list again. Nexus queries the selected provider adapter and presents the advertised models and, where supplied, loaded or active status and context length.

Model inventories are role- and endpoint-specific. An identifier found on a
text endpoint is not proof that the image or embedding endpoint supports it.
The Turn Intent classifier role is retired, so it has no current profile,
inventory, or credential to configure.

For LM Studio native text, Nexus pins requests to the advertised loaded instance. For generic compatible providers, model metadata may omit context length; the profile then allows a configured context value.

For Sogni illustration profiles, Nexus queries Sogni's media catalog at `/api/v1/models/list` and keeps records whose `media` value is `image`. Do not use Sogni's OpenAI-compatible `/v1/models` route for this picker: that route is the account's LLM catalog. The media inventory is still a convenience, not a generation-capability guarantee. If it omits the desired image model, enter the exact model ID manually. Disable **Attempt model discovery** when the endpoint does not provide a useful inventory; generation can still use a manually configured model.

For OpenRouter illustration profiles, Nexus uses the dedicated image-model inventory and excludes entries that explicitly advertise a non-image output modality. Endpoint pricing is shown as image pricing with its reported billing unit and remains distinct from text-model input/output token pricing.

For OpenAI-compatible and LM Studio illustration profiles, Nexus lists the models that report image output, or whose ID or name contains a known image model family. Models that report another output are left out. If none is recognized, the list shows every model that does not say what it makes. Enter the ID of any other model under **Custom model ID**. An ID found this way is not proof that the server can draw with it.

## Why the model list is unavailable

Nexus asks for the list from its own server, not from your browser. The message says what went wrong, and names the host from the **Base URL** field where that helps. It is the same for a saved profile and for one you have not saved yet. Correct the cause, then choose **Refresh endpoint**.

| Message | What to do |
| --- | --- |
| This installation may not connect to `192.0.2.10` | The address is in a private network or uses plain HTTP, and the operator has not allowed it. Enter a host name of the same server that is already allowed, or add the host name or IP address to [`PROVIDER_NETWORK_ALLOWLIST`](../../installation/environment-configuration.md) and restart Nexus. With Compose, that is `docker compose up -d` after the change in `.env`; `docker compose restart` does not read the file again. Allowing a host name does not allow its IP address: enter the address the way it is listed. |
| The server does not know the host name `models.example` | Check the name. Names ending in `.local` usually do not work inside a container. Use the IP address. |
| The server could not connect to `192.0.2.10:8080` | Check the port, and that the provider is running and listens on the network and not only on `127.0.0.1`. |
| `192.0.2.10` did not answer in time | Check the address and the provider, or raise the request timeout. |
| `models.example` sends the request on to another address | Nexus does not follow a provider to another address. Enter the final address. Often it is the same one with `https`. |
| HTTP 401. Check the provider credentials and permissions | Enter the API key again. |
| Access to the model list is forbidden (HTTP 403) | The API key is valid but may not list models. Change what the key may do, or enter the ID under **Custom model ID**. |
| The model list endpoint was not found (HTTP 404), or the provider returned an invalid model list | The base URL or the provider type does not fit the server. LM Studio and OpenAI-compatible servers keep their lists at different addresses. If the server has no list, enter the ID under **Custom model ID**. |
| Check the endpoint and credentials, then refresh | Nexus does not know the cause. Check the base URL, the provider type and the API key. |

No message shows which addresses are allowed, or what the provider wrote in its answer.

## Check text model support

Choose **Check operation** in the picker to group models by structured output support for Story, Choices, continuity review or a Game operation. **Verified** means Nexus has current evidence for the selected operation and delivery mode. **Unverified** includes listings with missing or expired records. **Incompatible** means the provider explicitly rules out text output or the operation is unsupported. All groups remain selectable. A gateway can accept a **Custom model ID** even if it omits the ID from its inventory.

When a provider supplies a shutdown date, Nexus shows **Retiring** before that date and **Retired** from that date in UTC. The date is advisory and independent of verification. A date in a model name has no effect.

The readiness card combines health, model inventory and schema verification. A profile with **Legacy JSON** sends no schemas, so its card shows **Not applicable** for structured output and needs only the other two. Edit the profile, open **Advanced model and provider settings**, and expand **Operation details and schema hashes** to inspect the evidence for each operation. Game and Storyteller use different sets of operations. Streaming Story requires a common verified schema for streaming and whole-response recovery. Continuity review has its own status.

## Refresh and choose a model

**Unlisted** means a successful refresh omitted the selected ID. **Unavailable** means Nexus could not check the inventory. If you see cached results, refresh the endpoint after checking the connection and credentials.

Refreshing the list or closing the picker keeps your model ID, context window, maximum output and structured output policy. This also applies when the list is empty or omits a custom ID. The model field on a new profile stays blank until you choose a model or enter a custom ID.

For text profiles, choosing a listed model applies its advertised context window and limits the maximum output to leave room for input. If you switch to a custom ID without a listed context window, check the restored editable limits. Changing the model keeps **Structured output**. If it is **Require verified schema**, check verification for the new model before saving, because its turns are refused without it.

After choosing a model, select **Save provider**. Campaigns that follow your default use it if the profile is the default for its role. Otherwise choose the profile on the campaign's page.
