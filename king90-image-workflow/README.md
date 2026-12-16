# King90 Image Workflow

Cloudflare Worker + Workflows project that uploads an image, generates a one-sentence AI description, sends a Slack approval link, then publishes the image after approval.

## Setup

```bash
cd king90-image-workflow
npm install
```

Create the R2 bucket:

```bash
npx wrangler r2 bucket create king90-images
```

Create a Slack incoming webhook:

1. Go to https://api.slack.com/apps
2. Create a new app from scratch
3. Open **Incoming Webhooks**
4. Turn webhooks on
5. Add a webhook to your approval channel
6. Copy the webhook URL

Save the webhook URL as a Worker secret:

```bash
npx wrangler secret put SLACK_WEBHOOK_URL
```

## Deploy

```bash
npm run deploy
```

## Test upload

```bash
curl -X POST https://king90-image-workflow.YOUR_SUBDOMAIN.workers.dev/upload \
  -F "image=@./test.jpg"
```

Slack will receive an approval link. Click it to publish the image.

## Routes

- `POST /upload` with multipart form field `image`
- `GET /approve/:workflowInstanceId?token=...`
- `GET /status/:workflowInstanceId`
- `GET /public/uploads/...`

## Note

If Wrangler complains about workflow event payload shape, change both uses of:

```ts
event: "approved"
```

to:

```ts
type: "approved"
```
