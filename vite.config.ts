import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import { S3Client, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'

const allowedExtensions = new Set(['.xlsx', '.xls', '.csv'])
const maxFileSize = 50 * 1024 * 1024
const fileFolders = [
  { includes: ['customer', 'customers'], folder: 'customer' },
  { includes: ['marketing', 'campaign'], folder: 'marketing' },
  { includes: ['product', 'banking'], folder: 'products' },
]

class CognitoAuthError extends Error {}

function stagedFilesApi(env: Record<string, string>): Plugin {
  const stagedDirectory = path.resolve(process.cwd(), 'src/assets/staged')
  let s3Client: S3Client | undefined
  let cognitoJwks: ReturnType<typeof createRemoteJWKSet> | undefined
  const s3Bucket = env.AWS_S3_BUCKET
  const s3Region = env.AWS_REGION
  const cognitoRegion = env.AWS_COGNITO_REGION || s3Region
  const cognitoUserPoolId = env.AWS_COGNITO_USER_POOL_ID
  const cognitoClientId = env.VITE_COGNITO_CLIENT_ID
  const cognitoAdminGroup = env.AWS_COGNITO_ADMIN_GROUP || 'Admin'

  const getS3Client = () => {
    if (!s3Bucket || !s3Region) {
      throw new Error('S3 is not configured. Set AWS_S3_BUCKET and AWS_REGION in your .env file.')
    }
    // The SDK resolves local AWS profiles/SSO or the hosting environment's IAM role.
    s3Client ??= new S3Client({ region: s3Region })
    return s3Client
  }

  const verifyCognitoAccessToken = async (req: IncomingMessage) => {
    const authorization = req.headers.authorization
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : ''
    if (!token) throw new CognitoAuthError('Sign in with AWS Cognito to continue.')
    if (!cognitoRegion || !cognitoUserPoolId || !cognitoClientId) {
      throw new Error('Cognito is not configured. Set AWS_COGNITO_REGION, AWS_COGNITO_USER_POOL_ID, and VITE_COGNITO_CLIENT_ID in .env.')
    }

    const issuer = `https://cognito-idp.${cognitoRegion}.amazonaws.com/${cognitoUserPoolId}`
    cognitoJwks ??= createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`))
    let payload
    try {
      ;({ payload } = await jwtVerify(token, cognitoJwks, { issuer }))
    } catch {
      throw new CognitoAuthError('Cognito access token is invalid or expired.')
    }
    const groups = Array.isArray(payload['cognito:groups']) ? payload['cognito:groups'] : []
    if (payload.token_use !== 'access' || payload.client_id !== cognitoClientId || !groups.includes(cognitoAdminGroup)) {
      throw new CognitoAuthError('Cognito access token is not valid for this application or administrator group.')
    }
  }

  const folderForFile = (fileName: string) => {
    const lowerName = fileName.toLowerCase()
    return fileFolders.find((rule) => rule.includes.some((keyword) => lowerName.includes(keyword)))?.folder
  }

  const middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const requestUrl = new URL(req.url ?? '/', 'http://localhost')
    if (!requestUrl.pathname.startsWith('/api/staged-files')
      && requestUrl.pathname !== '/api/s3-files'
      && requestUrl.pathname !== '/api/s3-upload') {
      next()
      return
    }

    const remoteAddress = req.socket.remoteAddress ?? ''
    if (remoteAddress && remoteAddress !== '127.0.0.1' && remoteAddress !== '::1' && remoteAddress !== '::ffff:127.0.0.1') {
      res.statusCode = 403
      res.end('The local data API only accepts connections from this computer.')
      return
    }

    const sendJson = (status: number, value: unknown) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(JSON.stringify(value))
    }

    try {
      mkdirSync(stagedDirectory, { recursive: true })
      const fileName = path.basename(decodeURIComponent(requestUrl.pathname.slice('/api/staged-files/'.length)))
      if (requestUrl.pathname === '/api/staged-files' && req.method === 'GET') {
        const files = readdirSync(stagedDirectory, { withFileTypes: true })
          .filter((entry) => entry.isFile() && allowedExtensions.has(path.extname(entry.name).toLowerCase()))
          .map((entry) => {
            const fullPath = path.join(stagedDirectory, entry.name)
            const stats = statSync(fullPath)
            return { name: entry.name, size: stats.size, modifiedAt: stats.mtime.toISOString() }
          })
          .sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt))
        sendJson(200, files)
        return
      }

      if (requestUrl.pathname === '/api/staged-files' && req.method === 'POST') {
        const requestedName = req.headers['x-staged-file-name']
        const decodedName = decodeURIComponent(Array.isArray(requestedName) ? requestedName[0] ?? '' : requestedName ?? '')
        const safeName = path.basename(decodedName.replaceAll('\\', '/'))
        if (!safeName || safeName === '.' || safeName === '..' || !allowedExtensions.has(path.extname(safeName).toLowerCase())) {
          sendJson(400, { error: 'Choose an Excel or CSV file with a valid filename.' })
          return
        }
        if (existsSync(path.join(stagedDirectory, safeName))) {
          sendJson(409, { error: 'A file with this name is already staged. Unstage it first to replace it.' })
          return
        }

        const chunks: Buffer[] = []
        let totalBytes = 0
        let tooLarge = false
        req.on('data', (chunk: Buffer | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          totalBytes += bytes.length
          if (totalBytes > maxFileSize) {
            tooLarge = true
            return
          }
          chunks.push(bytes)
        })
        req.on('end', () => {
          if (tooLarge) {
            sendJson(413, { error: 'Each staged file must be 50 MB or smaller.' })
            return
          }
          writeFileSync(path.join(stagedDirectory, safeName), Buffer.concat(chunks))
          sendJson(201, { name: safeName, size: totalBytes })
        })
        return
      }

      if (requestUrl.pathname === '/api/s3-files' && req.method === 'GET') {
        void (async () => {
          try {
            await verifyCognitoAccessToken(req)
            const client = getS3Client()
            const files: Array<{ name: string; key: string; folder: string; size: number; modifiedAt: string | null }> = []
            let continuationToken: string | undefined
            do {
              const result = await client.send(new ListObjectsV2Command({
                Bucket: s3Bucket,
                ContinuationToken: continuationToken,
              }))
              for (const object of result.Contents ?? []) {
                if (!object.Key || object.Key.endsWith('/')) continue
                const [folder, ...nameParts] = object.Key.split('/')
                files.push({
                  name: nameParts.join('/') || folder,
                  key: object.Key,
                  folder,
                  size: object.Size ?? 0,
                  modifiedAt: object.LastModified?.toISOString() ?? null,
                })
              }
              continuationToken = result.IsTruncated ? result.NextContinuationToken : undefined
            } while (continuationToken)
            sendJson(200, files)
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Could not list S3 objects.'
            sendJson(error instanceof CognitoAuthError ? 401 : 503, { error: message })
          }
        })()
        return
      }

      if (requestUrl.pathname === '/api/s3-upload' && req.method === 'POST') {
        void (async () => {
          try {
            await verifyCognitoAccessToken(req)
            const client = getS3Client()
            const stagedFiles = readdirSync(stagedDirectory, { withFileTypes: true })
              .filter((entry) => entry.isFile() && allowedExtensions.has(path.extname(entry.name).toLowerCase()))
              .map((entry) => entry.name)
            const results: Array<{ name: string; key?: string; status: 'uploaded' | 'error'; message?: string }> = []

            for (const name of stagedFiles) {
              const folder = folderForFile(name)
              if (!folder) {
                results.push({ name, status: 'error', message: 'Filename does not match a destination folder (customer, marketing, or products).' })
                continue
              }

              const fullPath = path.join(stagedDirectory, name)
              const key = `${folder}/${name}`
              try {
                await client.send(new PutObjectCommand({
                  Bucket: s3Bucket,
                  Key: key,
                  Body: readFileSync(fullPath),
                  ContentType: path.extname(name).toLowerCase() === '.csv'
                    ? 'text/csv'
                    : path.extname(name).toLowerCase() === '.xls'
                      ? 'application/vnd.ms-excel'
                      : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                }))
                unlinkSync(fullPath)
                results.push({ name, key, status: 'uploaded' })
              } catch (error) {
                results.push({ name, key, status: 'error', message: error instanceof Error ? error.message : 'S3 upload failed.' })
              }
            }

            sendJson(200, { bucket: s3Bucket, results })
          } catch (error) {
            const message = error instanceof Error ? error.message : 'Could not connect to S3.'
            sendJson(error instanceof CognitoAuthError ? 401 : 503, { error: message })
          }
        })()
        return
      }

      if (requestUrl.pathname.startsWith('/api/staged-files/') && fileName && fileName !== '.' && fileName !== '..') {
        const fullPath = path.join(stagedDirectory, fileName)
        if (path.dirname(fullPath) !== stagedDirectory) {
          sendJson(400, { error: 'Invalid staged filename.' })
          return
        }

        if (req.method === 'GET') {
          if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
            sendJson(404, { error: 'Staged file not found.' })
            return
          }
          res.statusCode = 200
          res.setHeader('Content-Type', path.extname(fileName).toLowerCase() === '.csv' ? 'text/csv' : 'application/octet-stream')
          res.setHeader('Content-Length', statSync(fullPath).size)
          createReadStream(fullPath).pipe(res)
          return
        }

        if (req.method === 'DELETE') {
          if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
            sendJson(404, { error: 'Staged file not found.' })
            return
          }
          unlinkSync(fullPath)
          sendJson(200, { name: fileName, removed: true })
          return
        }
      }

      sendJson(405, { error: 'Unsupported staging request.' })
    } catch (error) {
      console.error('Staged files API error:', error)
      sendJson(500, { error: 'The staged files directory could not be accessed.' })
    }
  }

  return {
    name: 'local-staged-files-api',
    configureServer(server) {
      server.middlewares.use(middleware)
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware)
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  return {
    plugins: [react(), stagedFilesApi(env)],
  }
})
