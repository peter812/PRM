# PRM (personal realationship manager)

# WARNING: I have no real experience with any of the code in this repo, it was all genned with AI


a CRM adjacent tool for managing personal realatioships with a UI that takes queues from Obsidain.md



## Quick Start

Get up and running in seconds:

#### setup postgres server


#### Deploy with docker compose

- clone the repo
- generate key for PRM
- connect S3 storage for images
- copy `.env.example` to `.env` and set `POSTGRES_PASSWORD` and `SESSION_SECRET`

```
docker compose -f docker-compose.prod.yml up -d --build
```

For a Docker dev environment (Vite, source mounted) use `docker compose -f docker-compose.dev.yml up -d`.

## Having issues? Want a feature?
Add an issue in the github:
Make sure to add info about your OS, Version, and stats like the DB

#### want faster communication check out my discord server:
[My discord](https://l.pbe.im/discord)
