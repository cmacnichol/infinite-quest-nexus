# Quick start

This guide starts Nexus on your computer, connects it to a model in LM Studio, and ends with the first turn of a story. The steps are written for Docker Desktop. [On Linux with Docker Engine](#on-linux-with-docker-engine) says what differs there.

::: tip Without a copy of the repository
From `1.0.0-rc.1`, you can [install from the published image](../installation/published-image.md) instead of steps 1 and 2.
:::

## What you need

- Docker Desktop with Linux containers and the Compose plugin
- Git
- At least 2 GB of available memory for Nexus, and what your model needs
- [LM Studio](https://lmstudio.ai/) with a chat model

Another text provider works too. See [Configure text providers](../nexus-guide/providers/text.md).

## 1. Get Nexus and create its settings

```powershell
git clone https://github.com/cmacnichol/infinite-quest-nexus.git
```

```powershell
cd infinite-quest-nexus
```

```powershell
Copy-Item .env.example .env
```

```powershell
notepad .env
```

Set two values and save the file:

- `POSTGRES_PASSWORD`: a password for the database. Use letters and digits only.
- `PROVIDER_NETWORK_ALLOWLIST=host.docker.internal`: remove the `#` in front of this line. It allows Nexus to connect to LM Studio on your computer. Nexus refuses private addresses that are not in this list.

Nexus creates its own encryption key for provider API keys on the first start. Set `CREDENTIAL_ENCRYPTION_KEY` only when you restore an existing installation.

## 2. Start Nexus

```powershell
docker compose up -d --build
```

The first start downloads the database image and builds the application. This takes a few minutes. Then open `http://localhost:8080/health/ready`. It answers with `"status":"ready"` when Nexus has reached its database.

Nexus has no login, so only this computer can open it. For other devices, see [Network access](../installation/network-access.md#open-nexus-to-other-devices).

::: tip Port 8080 is in use
Add `APP_PORT=8090` to `.env`, run `docker compose up -d` again, and use that port in the addresses below.
:::

## 3. Start the model

In LM Studio, load a chat model with a context length of 32,768 tokens or more, and start its local server. The server uses port 1234. With the `lms` command, list your models and load one by its name:

```powershell
lms ls
```

```powershell
lms load MODEL_NAME --context-length 32768
```

```powershell
lms server start
```

With Docker Desktop, the server does not have to be open to your network.

## 4. Connect Nexus to the model

1. Open `http://localhost:8080/`. Home says that no story text provider is set up yet.
2. Select **Set up a story text provider**, then **New provider profile**.
3. Keep **LM Studio native** and **Story text**.
4. Change **Base URL** to `http://host.docker.internal:1234`. The suggested `http://localhost:1234` does not work here, because inside a container `localhost` is the container itself.
5. Select **Refresh models** and choose the model marked **Active**.
6. Select **Save provider**.
7. On the **Story text** card, select **Check model inventory**. The card then says **Ready**.

## 5. Create a small world

1. Open **Worlds** and select **Create world**.
2. Choose **Manual**, then select **Continue manually**.
3. Fill in these fields. The others can stay empty.
   - **Title**: `The Lighthouse at Grey Point`
   - **Premise**: `Grey Point is a small fishing town. Its lighthouse has been dark for ten years. Last night the lamp was burning again, and nobody will say who lit it.`
   - **First action**: `I walk up the cliff path to the lighthouse and knock on the door.`
4. Select **Continue** until you reach **Characters**, then select **Add character**. A world can be saved without a character, but a story needs one.
5. Choose **Manual** and select **Continue**. Enter the **Name** `Mira Vale` and select **Continue**. Enter the **Role** `The new harbour pilot, curious and careful`, then select **Add to world draft**.
6. Select **Continue**, then **Create world**.

**AI-assisted** writes the world and its characters from a short description. It takes several long answers from the model, and small local models do not always manage them. Try it after your first story.

## 6. Play the first turn

1. In the world, open **Publish & versions** and select **Publish a new version**.
2. Under **Version 1**, select **New campaign**.
3. Enter a **Campaign title** and select **Create and start**.
4. Select **Begin Story**.

**Writing Turn 1…** shows that the model is working. A local model often needs one to three minutes, and longer when it thinks before it answers. The turn is finished when you see its text, **Turn 1 of 1**, and suggestions for what to do next. Select a suggestion or write your own action to play the next turn.

## If a step fails

| What you see | What to do |
| --- | --- |
| `docker compose` asks for `POSTGRES_PASSWORD` | The file `.env` is missing or its password is empty. Repeat step 1. |
| Nexus does not become ready | Read the last messages with `docker compose logs --tail 50 infinitequest-app`. Then see [Troubleshoot operations](../operations/troubleshooting.md#application-never-becomes-ready). |
| **This installation may not connect to host.docker.internal** | `PROVIDER_NETWORK_ALLOWLIST` is not set. Correct `.env` and run `docker compose up -d`. `docker compose restart` does not read `.env` again. |
| **The server could not connect to …** | The LM Studio server is not running, or the address or port is wrong. |
| Another message instead of the model list | See [Why the model list is unavailable](../nexus-guide/providers/model-discovery.md#why-the-model-list-is-unavailable). |
| The **Story text** card says **Not ready** | Select **Check model inventory**. If it stays, the lines on the card say what is missing. See [Diagnose provider health and errors](../nexus-guide/providers/health-and-errors.md). |
| **Begin Story** cannot be selected | No story text provider is enabled. Select **Set up a text provider** below it. |
| The turn stops with an error | The story says why and what to do next. If the model often writes unusable answers, try a larger one. |

## On Linux with Docker Engine

The steps are the same, with these differences:

- Use `cp .env.example .env` and your own editor.
- `host.docker.internal` does not exist there. Use the address of your computer in its network, for example `192.0.2.10`, in `.env` (`PROVIDER_NETWORK_ALLOWLIST=192.0.2.10`) and in the **Base URL** (`http://192.0.2.10:1234`).
- LM Studio answers only programs on the same computer until you start its server with `lms server start --bind 0.0.0.0`. Other devices in your network can then use it too, so allow port 1234 in your firewall only where it is needed.

Docker Desktop for Linux has `host.docker.internal`, so the steps above apply unchanged.

## Stop without deleting data

```powershell
docker compose down
```

This keeps all four volumes: the database, pictures, archives, and the encryption key. Start Nexus again with `docker compose up -d`.

::: danger
`docker compose down --volumes` deletes all four volumes, with every world and story. Use it only for an intentional reset after confirming that no data must be retained.
:::

## Next

- [Create your first world](./first-world.md) explains drafts, versions and characters.
- [Generate your first story turn](./first-story-turn.md) explains what happens during a turn.
- [Back up and restore](../operations/backup-restore.md) before you rely on your stories.
