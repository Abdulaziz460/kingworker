import {
  WorkflowEntrypoint,
  WorkflowEvent,
  WorkflowStep,
} from "cloudflare:workers";

type Env = {
  BUCKET: R2Bucket;
  AI: Ai;
  IMAGE_WORKFLOW: Workflow;
  SLACK_WEBHOOK_URL: string;
};

type ImageWorkflowPayload = {
  imageKey: string;
  workflowInstanceId: string;
  approvalToken: string;
  baseUrl: string;
  fileName: string;
  contentType: string;
};

function json(data: unknown, init?: ResponseInit) {
  return Response.json(data, init);
}

function normalizeAiDescription(result: unknown): string {
  if (typeof result === "string") return result;

  if (
    result &&
    typeof result === "object" &&
    "description" in result &&
    typeof (result as { description?: unknown }).description === "string"
  ) {
    return (result as { description: string }).description;
  }

  if (
    result &&
    typeof result === "object" &&
    "response" in result &&
    typeof (result as { response?: unknown }).response === "string"
  ) {
    return (result as { response: string }).response;
  }

  return JSON.stringify(result);
}

export class ImageProcessingWorkflow extends WorkflowEntrypoint<
  Env,
  ImageWorkflowPayload
> {
  async run(event: WorkflowEvent<ImageWorkflowPayload>, step: WorkflowStep) {
    const {
      imageKey,
      workflowInstanceId,
      approvalToken,
      baseUrl,
      fileName,
      contentType,
    } = event.payload;

    const imageData = await step.do("fetch image", async () => {
      const object = await this.env.BUCKET.get(imageKey);

      if (!object) {
        throw new Error(`Image not found: ${imageKey}`);
      }

      return await object.arrayBuffer();
    });

    const description = await step.do("generate description", async () => {
      const imageArray = Array.from(new Uint8Array(imageData));

      const result = await this.env.AI.run("@cf/llava-hf/llava-1.5-7b-hf", {
        image: imageArray,
        prompt: "Describe this image in one sentence.",
        max_tokens: 50,
      });

      return normalizeAiDescription(result);
    });

    await step.do("save pending approval metadata", async () => {
      await this.env.BUCKET.put(
        `pending/${workflowInstanceId}.json`,
        JSON.stringify(
          {
            imageKey,
            workflowInstanceId,
            approvalToken,
            fileName,
            description,
            status: "awaiting_approval",
            createdAt: new Date().toISOString(),
          },
          null,
          2
        ),
        {
          httpMetadata: {
            contentType: "application/json",
          },
        }
      );
    });

    await step.do("send Slack approval request", async () => {
      const approveUrl = `${baseUrl}/approve/${workflowInstanceId}?token=${encodeURIComponent(
        approvalToken
      )}`;
      const statusUrl = `${baseUrl}/status/${workflowInstanceId}`;

      const slackResponse = await fetch(this.env.SLACK_WEBHOOK_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          text: `King90 image is ready for approval: ${fileName}`,
          blocks: [
            {
              type: "header",
              text: {
                type: "plain_text",
                text: "King90 image ready for approval",
              },
            },
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `*File:* ${fileName}\n*Description:* ${description}`,
              },
            },
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `<${approveUrl}|Approve and publish> · <${statusUrl}|Check status>`,
              },
            },
          ],
        }),
      });

      if (!slackResponse.ok) {
        throw new Error(
          `Slack webhook failed: ${slackResponse.status} ${await slackResponse.text()}`
        );
      }
    });

    await step.waitForEvent("await approval", {
      event: "approved",
      timeout: "24 hours",
    });

    await step.do("publish image", async () => {
      await this.env.BUCKET.put(`public/${imageKey}`, imageData, {
        httpMetadata: {
          contentType,
        },
      });
    });

    await step.do("publish description", async () => {
      await this.env.BUCKET.put(
        `public/${imageKey}.description.json`,
        JSON.stringify(
          {
            imageKey,
            fileName,
            description,
            publishedAt: new Date().toISOString(),
          },
          null,
          2
        ),
        {
          httpMetadata: {
            contentType: "application/json",
          },
        }
      );
    });

    await step.do("mark as published", async () => {
      await this.env.BUCKET.put(
        `pending/${workflowInstanceId}.json`,
        JSON.stringify(
          {
            imageKey,
            workflowInstanceId,
            fileName,
            description,
            status: "published",
            publicUrl: `${baseUrl}/public/${imageKey}`,
            publishedAt: new Date().toISOString(),
          },
          null,
          2
        ),
        {
          httpMetadata: {
            contentType: "application/json",
          },
        }
      );
    });

    return {
      status: "published",
      imageKey,
      publicUrl: `${baseUrl}/public/${imageKey}`,
      description,
    };
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const baseUrl = `${url.protocol}//${url.host}`;

    if (request.method === "POST" && url.pathname === "/upload") {
      const formData = await request.formData();
      const file = formData.get("image");

      if (!(file instanceof File)) {
        return json(
          {
            error: "Missing image file. Upload using form field named `image`.",
          },
          { status: 400 }
        );
      }

      const workflowInstanceId = crypto.randomUUID();
      const approvalToken = crypto.randomUUID();
      const safeFileName = file.name.replace(/[^\w.\-]+/g, "_");
      const contentType = file.type || "application/octet-stream";
      const imageKey = `uploads/${workflowInstanceId}-${safeFileName}`;

      await env.BUCKET.put(imageKey, file.stream(), {
        httpMetadata: {
          contentType,
        },
      });

      const instance = await env.IMAGE_WORKFLOW.create({
        id: workflowInstanceId,
        params: {
          imageKey,
          workflowInstanceId,
          approvalToken,
          baseUrl,
          fileName: safeFileName,
          contentType,
        },
      });

      return json({
        ok: true,
        message: "Image uploaded. King90 workflow started and sent approval to Slack.",
        imageKey,
        workflowInstanceId: instance.id,
        statusUrl: `${baseUrl}/status/${instance.id}`,
      });
    }

    if (
      (request.method === "GET" || request.method === "POST") &&
      url.pathname.startsWith("/approve/")
    ) {
      const workflowInstanceId = url.pathname.replace("/approve/", "");
      const token = url.searchParams.get("token");

      if (!workflowInstanceId || !token) {
        return json(
          {
            error: "Missing workflow instance ID or approval token.",
          },
          { status: 400 }
        );
      }

      const metadataObject = await env.BUCKET.get(`pending/${workflowInstanceId}.json`);

      if (!metadataObject) {
        return json(
          {
            error: "Approval request not found.",
          },
          { status: 404 }
        );
      }

      const metadata = (await metadataObject.json()) as {
        approvalToken?: string;
        status?: string;
      };

      if (metadata.approvalToken !== token) {
        return json(
          {
            error: "Invalid approval token.",
          },
          { status: 403 }
        );
      }

      if (metadata.status === "published") {
        return new Response(
          "<h1>Already published</h1><p>This King90 image was already approved and published.</p>",
          {
            headers: {
              "content-type": "text/html",
            },
          }
        );
      }

      const instance = await env.IMAGE_WORKFLOW.get(workflowInstanceId);

      await instance.sendEvent({
        event: "approved",
      });

      return new Response(
        `<h1>Approved</h1><p>The King90 image has been approved. The workflow will publish it now.</p><p><a href="/status/${workflowInstanceId}">Check status</a></p>`,
        {
          headers: {
            "content-type": "text/html",
          },
        }
      );
    }

    if (request.method === "GET" && url.pathname.startsWith("/status/")) {
      const workflowInstanceId = url.pathname.replace("/status/", "");

      if (!workflowInstanceId) {
        return json(
          {
            error: "Missing workflow instance ID.",
          },
          { status: 400 }
        );
      }

      const instance = await env.IMAGE_WORKFLOW.get(workflowInstanceId);
      const workflowStatus = await instance.status();
      const metadataObject = await env.BUCKET.get(`pending/${workflowInstanceId}.json`);
      const metadata = metadataObject ? await metadataObject.json() : null;

      return json({
        ok: true,
        workflowInstanceId,
        workflowStatus,
        metadata,
      });
    }

    if (request.method === "GET" && url.pathname.startsWith("/public/")) {
      const key = url.pathname.replace("/public/", "public/");
      const object = await env.BUCKET.get(key);

      if (!object) {
        return json(
          {
            error: "Published file not found.",
          },
          { status: 404 }
        );
      }

      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set("etag", object.httpEtag);

      return new Response(object.body, {
        headers,
      });
    }

    return json({
      name: "King90 Image Workflow",
      routes: {
        upload: "POST /upload with multipart form field `image`",
        approve: "GET /approve/:workflowInstanceId?token=...",
        status: "GET /status/:workflowInstanceId",
        publicFile: "GET /public/uploads/...",
      },
    });
  },
};
