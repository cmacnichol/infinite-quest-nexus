# Verify an installation

## Container state

```powershell
docker compose ps
```

Both services should be running and healthy.

## Liveness

```powershell
Invoke-RestMethod http://localhost:8080/health/live
```

Liveness confirms that the API process can answer. It does not probe PostgreSQL, providers, workers, or asset writability.

## Readiness

```powershell
Invoke-RestMethod http://localhost:8080/health/ready
```

Readiness queries PostgreSQL and requires the `vector` extension. It returns database and pgvector versions. It does not test provider connectivity, durable job progress, or generated-asset writes.

## Product smoke test

Open `http://localhost:8080/`. Under **Settings → Providers**, add a **Story text** profile and choose one of its models. Then create a world under **Worlds**. This verifies application writes and provider reachability more completely than the health endpoints alone.
