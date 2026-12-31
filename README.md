# DataFlow ETL Workspace

A modern React and TypeScript frontend for an introductory data engineering ETL pipeline. It provides a landing page, hardcoded administrator login, local Excel/CSV staging, spreadsheet preview, search, sheet switching, and CSV export.

## Features

- Responsive landing page
- Administrator login
- Persistent authenticated session for up to eight hours
- Protected admin dashboard access
- Logout from desktop or mobile dashboard controls
- Automatic session expiration and cross-tab session synchronization
- Stage multiple Excel and CSV files via file picker or drag-and-drop
- Save staged files in `src/assets/staged/` on the machine running the Vite server
- Browse all staged files, preview them, and unstage (delete) individual files
- Upload one staged file at a time by dragging it to the S3 bucket root or a folder
- Show S3 bucket contents grouped under `customer/`, `marketing/`, and `products/`
- Remove a file from local staging only after its S3 upload succeeds
- Delete uploaded objects permanently from the S3 bucket using an individual trash control
- Keep failed files staged and show per-file error details
- In-browser parsing with `xlsx`
- Multiple worksheet tabs
- Search across parsed rows
- CSV export of current filtered results
- Responsive admin dashboard
- File contents are written to the local project staging directory by a Vite middleware API

## Demo Credentials

- **Username:** `admin`
- **Password:** `Masterbox!12`

## Supported Formats

- `.xlsx`
- `.xls`
- `.csv`

Each file can be up to 50 MB. For fast browser rendering, the preview displays the first 500 matching rows. Export includes all matching rows in the active sheet.

## Local Staging

Staged files are copied to `src/assets/staged/` on the same machine where the Vite process is running. The dashboard lists files from that directory, reads them back for in-browser preview, and deletes them from disk when **Unstage** is selected. Files with duplicate names are not overwritten; unstage the existing file first if you need to replace it.

The local staging API is provided by the Vite development and preview server. It is intended for local development and is not a production file-storage service. A static deployment without a server-side API will not be able to stage files.

## AWS Cognito and S3 Setup

Create a local `.env` file in the project root (all `.env*` files are Git-ignored) and set:

```env
VITE_AWS_REGION=us-east-1
VITE_AWS_S3_BUCKET=your-bucket-name
VITE_COGNITO_REGION=us-east-1
VITE_COGNITO_USER_POOL_ID=us-east-1_example
VITE_COGNITO_CLIENT_ID=your-public-user-pool-app-client-id
VITE_COGNITO_DOMAIN=https://your-domain.auth.us-east-1.amazoncognito.com
VITE_COGNITO_REDIRECT_URI=http://localhost:5173/
VITE_COGNITO_IDENTITY_POOL_ID=us-east-1:xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
```

Create an Amazon Cognito User Pool and Hosted UI app client with Authorization Code + PKCE. Create a Cognito Identity Pool and configure the User Pool as its authentication provider. Use an enhanced-auth identity-pool role or role mappings that return an IAM role limited to the required S3 prefix actions. The browser exchanges the Cognito ID token for temporary STS credentials through `fromCognitoIdentityPool`; no AWS access keys or server-side S3 credentials are required.

S3 listing, per-file drag-and-drop uploads, and object deletion run directly in the browser. Drag a staged file onto **Bucket root** to store it as `<filename>`, or onto a folder card to store it as `<folder>/<filename>`. The app obtains temporary credentials from Cognito, uploads only the dropped file with `PutObject`, and removes its local staged copy only after S3 confirms success. If AWS sign-in is required, the selected file and destination are resumed after sign-in. Failed uploads remain staged.

Configure the bucket CORS policy from AWS CLI CloudShell. This command creates a temporary configuration in CloudShell, applies it to S3, and does not require a local project file:

```bash
cat <<'EOF' > /tmp/cors.json
{
  "CORSRules": [
    {
      "AllowedHeaders": ["*"],
      "AllowedMethods": ["GET", "PUT", "POST", "DELETE", "HEAD"],
      "AllowedOrigins": ["http://localhost:5173"],
      "ExposeHeaders": ["ETag"],
      "MaxAgeSeconds": 3600
    }
  ]
}
EOF

aws s3api put-bucket-cors \
  --bucket banking-etl-demo-rohit \
  --region us-east-1 \
  --cors-configuration file:///tmp/cors.json

aws s3api get-bucket-cors \
  --bucket banking-etl-demo-rohit \
  --region us-east-1
```

For production, replace `http://localhost:5173` with the deployed HTTPS origin and scope IAM permissions to the intended S3 keys. Include the bucket-root keys if users should be able to drop files at the root, along with any folder prefixes they may target.

## Run Locally

Requirements: Node.js 18 or newer.

```bash
npm install
npm run dev
```

Open the local URL printed by Vite, usually `http://localhost:5173`.

## Build for Production

```bash
npm run build
npm run preview
```

## Project Structure

```text
src/
├── App.tsx      # Landing, login, staging dashboard, preview, and export flows
├── App.css      # Responsive UI styles
├── index.css    # Global reset and typography
├── assets/
│   └── staged/  # Local staged files (ignored by Git)
└── main.tsx     # React entry point
```

## Technology

- React 19
- TypeScript
- Vite
- AWS SDK for JavaScript S3 client (browser-side)
- AWS Cognito Identity credential provider for temporary STS credentials
- Amazon Cognito Hosted UI with Authorization Code + PKCE
- `jose` for server-side Cognito JWT verification
- Lucide React icons

## Session Behavior

- A successful login stores an administrator session in browser `localStorage`.
- The session remains active across page refreshes for up to eight hours.
- Expired or removed sessions automatically redirect protected dashboard users out of the workspace.
- Logging out removes the session and clears currently loaded workbook preview data.
- Session changes are synchronized between tabs using browser storage events.

## Security Note

The administrator credentials are intentionally hardcoded for this frontend demo. This is not secure authentication and should not be used in production. Production deployments should add a backend, password hashing, secure sessions or tokens, and server-side authorization.

The demo's hardcoded app login is separate from AWS access. S3 access requires Cognito Hosted UI sign-in and membership in the configured Cognito admin group.

The staging endpoints are also intended only for local development. S3 endpoints validate Cognito access-token signatures, issuer, app client, and admin group. Do not expose the Vite server to untrusted networks; production use requires a deployed authenticated backend with access controls and storage policies.
