import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, DragEvent, FormEvent } from 'react'
import * as XLSX from 'xlsx'
import { DeleteObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { fromCognitoIdentityPool } from '@aws-sdk/credential-providers'
import {
  ArrowRight,
  BarChart3,
  Check,
  Download,
  Eye,
  FileSpreadsheet,
  FolderInput,
  Layers3,
  LockKeyhole,
  LogOut,
  Menu,
  LoaderCircle,
  Search,
  ShieldCheck,
  Trash2,
  User,
  X,
  Zap,
} from 'lucide-react'
import './App.css'

type View = 'landing' | 'login' | 'dashboard'
type SheetRow = Record<string, unknown>

type WorkbookData = {
  name: string
  size: number
  sheetNames: string[]
  sheets: Record<string, SheetRow[]>
}

const ADMIN_USERNAME = 'admin'
const ADMIN_PASSWORD = 'Masterbox!12'
const SESSION_KEY = 'dataflow_admin_session'
const SESSION_DURATION_MS = 8 * 60 * 60 * 1000
const COGNITO_TOKEN_KEY = 'dataflow_cognito_token'
const COGNITO_PENDING_UPLOAD_KEY = 'dataflow_pending_s3_upload'
const COGNITO_PKCE_KEY = 'dataflow_cognito_pkce'

type AdminSession = {
  username: string
  expiresAt: number
}

type StagedFile = {
  name: string
  size: number
  modifiedAt: string
}

type S3File = {
  name: string
  key: string
  folder: string
  size: number
  modifiedAt: string | null
}

type S3UploadResult = {
  name: string
  key?: string
  status: 'uploaded' | 'error'
  message?: string
}

type CognitoTokenSession = {
  accessToken: string
  idToken: string
  expiresAt: number
}

function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function getValidSession(): AdminSession | null {
  try {
    const stored = localStorage.getItem(SESSION_KEY)
    if (!stored) return null
    const session = JSON.parse(stored) as AdminSession
    if (session.username !== ADMIN_USERNAME || session.expiresAt <= Date.now()) {
      localStorage.removeItem(SESSION_KEY)
      return null
    }
    return session
  } catch {
    localStorage.removeItem(SESSION_KEY)
    return null
  }
}

function getCognitoTokenSession(): CognitoTokenSession | null {
  try {
    const stored = sessionStorage.getItem(COGNITO_TOKEN_KEY)
    if (!stored) return null
    const session = JSON.parse(stored) as CognitoTokenSession
    return session.expiresAt > Date.now() ? session : null
  } catch {
    return null
  }
}

function toBase64Url(bytes: Uint8Array) {
  let binary = ''
  bytes.forEach((byte) => { binary += String.fromCharCode(byte) })
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function randomUrlSafeString() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
}

function createBrowserS3Client(idToken: string) {
  const region = (import.meta.env.VITE_COGNITO_REGION as string | undefined)
    ?? (import.meta.env.VITE_AWS_REGION as string | undefined)
    ?? 'us-east-1'
  const identityPoolId = import.meta.env.VITE_COGNITO_IDENTITY_POOL_ID as string | undefined
  const userPoolId = import.meta.env.VITE_COGNITO_USER_POOL_ID as string | undefined

  if (!identityPoolId) throw new Error('Set VITE_COGNITO_IDENTITY_POOL_ID in .env.')
  if (!userPoolId) throw new Error('Set VITE_COGNITO_USER_POOL_ID in .env.')

  const loginKey = `cognito-idp.${region}.amazonaws.com/${userPoolId}`
  return new S3Client({
    region,
    credentials: fromCognitoIdentityPool({
      clientConfig: { region },
      identityPoolId,
      logins: { [loginKey]: idToken },
    }),
  })
}

function App() {
  const initialSession = getValidSession()
  const [view, setView] = useState<View>(initialSession ? 'dashboard' : 'landing')
  const [isAuthenticated, setIsAuthenticated] = useState(Boolean(initialSession))
  const [sessionExpiresAt, setSessionExpiresAt] = useState(initialSession?.expiresAt ?? 0)
  const [username, setUsername] = useState(initialSession?.username ?? '')
  const [password, setPassword] = useState('')
  const [loginError, setLoginError] = useState('')
  const [workbook, setWorkbook] = useState<WorkbookData | null>(null)
  const [stagedFiles, setStagedFiles] = useState<StagedFile[]>([])
  const [hasLoadedStagedFiles, setHasLoadedStagedFiles] = useState(false)
  const [stagingStatus, setStagingStatus] = useState('')
  const [isStaging, setIsStaging] = useState(false)
  const [s3Files, setS3Files] = useState<S3File[]>([])
  const [isUploadingToS3, setIsUploadingToS3] = useState(false)
  const [s3Status, setS3Status] = useState('')
  const [s3Errors, setS3Errors] = useState<S3UploadResult[]>([])
  const [deletingS3Key, setDeletingS3Key] = useState<string | null>(null)
  const [cognitoToken, setCognitoToken] = useState<CognitoTokenSession | null>(getCognitoTokenSession)
  const [activeSheet, setActiveSheet] = useState('')
  const [search, setSearch] = useState('')
  const [isDragActive, setIsDragActive] = useState(false)
  const [s3DropTarget, setS3DropTarget] = useState<string | null>(null)
  const [isMenuOpen, setIsMenuOpen] = useState(false)
  const stageInputRef = useRef<HTMLInputElement>(null)
  const resumeS3UploadRef = useRef<{ name: string; destination: string | null } | null>(null)
  const uploadStagedFileRef = useRef<(file: StagedFile, destination: string | null) => Promise<void>>(async () => {})

  const logout = () => {
    localStorage.removeItem(SESSION_KEY)
    setIsAuthenticated(false)
    setSessionExpiresAt(0)
    setUsername('')
    setPassword('')
    setLoginError('')
    setWorkbook(null)
    setActiveSheet('')
    setSearch('')
    sessionStorage.removeItem(COGNITO_TOKEN_KEY)
    sessionStorage.removeItem(COGNITO_PENDING_UPLOAD_KEY)
    sessionStorage.removeItem(COGNITO_PKCE_KEY)
    setCognitoToken(null)
    setView('landing')
  }

  useEffect(() => {
    if (!isAuthenticated) return

    const remaining = sessionExpiresAt - Date.now()
    const timeoutId = window.setTimeout(logout, Math.max(remaining, 0))

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== SESSION_KEY) return
      const session = getValidSession()
      if (!session) {
        logout()
      } else {
        setIsAuthenticated(true)
        setSessionExpiresAt(session.expiresAt)
        setView('dashboard')
      }
    }

    window.addEventListener('storage', handleStorage)
    return () => {
      window.clearTimeout(timeoutId)
      window.removeEventListener('storage', handleStorage)
    }
  }, [isAuthenticated, sessionExpiresAt])

  const handleLogin = (event: FormEvent) => {
    event.preventDefault()
    if (username === ADMIN_USERNAME && password === ADMIN_PASSWORD) {
      const expiresAt = Date.now() + SESSION_DURATION_MS
      const session: AdminSession = { username: ADMIN_USERNAME, expiresAt }
      localStorage.setItem(SESSION_KEY, JSON.stringify(session))
      setSessionExpiresAt(expiresAt)
      setIsAuthenticated(true)
      setLoginError('')
      setPassword('')
      setView('dashboard')
    } else {
      setLoginError('Invalid username or password.')
    }
  }

  const refreshStagedFiles = async () => {
    try {
      const response = await fetch('/api/staged-files')
      if (!response.ok) throw new Error('Could not read the staged files directory.')
      setStagedFiles(await response.json() as StagedFile[])
      setHasLoadedStagedFiles(true)
    } catch (error) {
      setHasLoadedStagedFiles(true)
      setStagingStatus(error instanceof Error ? error.message : 'Could not load staged files.')
    }
  }

  const refreshS3Files = async () => {
    const tokenSession = getCognitoTokenSession()
    if (!tokenSession?.idToken) {
      setS3Files([])
      return
    }
    try {
      const bucket = import.meta.env.VITE_AWS_S3_BUCKET as string | undefined
      if (!bucket) throw new Error('Set VITE_AWS_S3_BUCKET in .env.')
      const client = createBrowserS3Client(tokenSession.idToken)
      const files: S3File[] = []
      let continuationToken: string | undefined

      do {
        const result = await client.send(new ListObjectsV2Command({
          Bucket: bucket,
          ContinuationToken: continuationToken,
        }))
        for (const object of result.Contents ?? []) {
          if (!object.Key || object.Key.endsWith('/')) continue
          const separator = object.Key.indexOf('/')
          const folder = separator === -1 ? '' : object.Key.slice(0, separator)
          files.push({
            name: separator === -1 ? object.Key : object.Key.slice(separator + 1),
            key: object.Key,
            folder,
            size: object.Size ?? 0,
            modifiedAt: object.LastModified?.toISOString() ?? null,
          })
        }
        continuationToken = result.IsTruncated ? result.NextContinuationToken : undefined
      } while (continuationToken)

      setS3Files(files)
      setS3Status('')
    } catch (error) {
      setS3Status(error instanceof Error ? error.message : 'Could not list S3 files.')
    }
  }

  useEffect(() => {
    if (isAuthenticated) {
      const refreshId = window.setTimeout(() => {
        void refreshStagedFiles()
        if (cognitoToken) void refreshS3Files()
      }, 0)
      return () => window.clearTimeout(refreshId)
    }
  }, [isAuthenticated, cognitoToken])

  const beginCognitoSignIn = async () => {
    const domain = import.meta.env.VITE_COGNITO_DOMAIN as string | undefined
    const clientId = import.meta.env.VITE_COGNITO_CLIENT_ID as string | undefined
    if (!domain || !clientId) {
      setS3Status('Configure VITE_COGNITO_DOMAIN and VITE_COGNITO_CLIENT_ID in .env before signing in.')
      return
    }

    const verifier = randomUrlSafeString()
    const challengeBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
    const challenge = toBase64Url(new Uint8Array(challengeBytes))
    const state = randomUrlSafeString()
    const redirectUri = (import.meta.env.VITE_COGNITO_REDIRECT_URI as string | undefined)
      || `${window.location.origin}${window.location.pathname}`
    sessionStorage.setItem(COGNITO_PKCE_KEY, JSON.stringify({ verifier, state }))

    const authorizeUrl = new URL('/oauth2/authorize', domain.startsWith('http') ? domain : `https://${domain}`)
    authorizeUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: 'openid email profile',
      state,
      code_challenge_method: 'S256',
      code_challenge: challenge,
      prompt: 'login',
    }).toString()
    window.location.assign(authorizeUrl.toString())
  }

  const uploadStagedFileToS3 = async (stagedFile: StagedFile, destination: string | null) => {
    if (isUploadingToS3) return
    const tokenSession = getCognitoTokenSession()
    if (!tokenSession?.idToken) {
      sessionStorage.setItem(COGNITO_PENDING_UPLOAD_KEY, JSON.stringify({ name: stagedFile.name, destination }))
      await beginCognitoSignIn()
      return
    }

    setIsUploadingToS3(true)
    setS3Errors([])
    setS3Status(`Uploading ${stagedFile.name} to ${destination ? `${destination}/` : 'bucket root'}…`)

    try {
      const bucket = import.meta.env.VITE_AWS_S3_BUCKET as string | undefined
      if (!bucket) throw new Error('Set VITE_AWS_S3_BUCKET in .env.')
      const client = createBrowserS3Client(tokenSession.idToken)
      const fileResponse = await fetch(`/api/staged-files/${encodeURIComponent(stagedFile.name)}`)
      if (!fileResponse.ok) throw new Error('Could not read the local staged file.')
      const blob = await fileResponse.blob()
      const key = destination ? `${destination}/${stagedFile.name}` : stagedFile.name

      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: new Uint8Array(await blob.arrayBuffer()),
        ContentType: stagedFile.name.toLowerCase().endsWith('.csv')
          ? 'text/csv'
          : stagedFile.name.toLowerCase().endsWith('.xls')
            ? 'application/vnd.ms-excel'
            : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }))

      const deleteResponse = await fetch(`/api/staged-files/${encodeURIComponent(stagedFile.name)}`, { method: 'DELETE' })
      if (!deleteResponse.ok) throw new Error('Uploaded to S3, but the local staged copy could not be removed.')

      await refreshStagedFiles()
      await refreshS3Files()
      setS3Status(`${stagedFile.name} uploaded to ${destination ? `${destination}/` : 'bucket root'}.`)
      if (workbook?.name === stagedFile.name) {
        setWorkbook(null)
        setActiveSheet('')
      }
    } catch (error) {
      setS3Errors([{ name: stagedFile.name, status: 'error', message: error instanceof Error ? error.message : 'S3 upload failed.' }])
      setS3Status('The staged file was kept locally because the S3 upload failed.')
    } finally {
      setIsUploadingToS3(false)
      setS3DropTarget(null)
    }
  }

  useEffect(() => {
    uploadStagedFileRef.current = uploadStagedFileToS3
  })

  const handleStagedFileDragStart = (event: DragEvent<HTMLElement>, stagedFile: StagedFile) => {
    event.dataTransfer.effectAllowed = 'copy'
    event.dataTransfer.setData('application/x-dataflow-staged-file', stagedFile.name)
    event.dataTransfer.setData('text/plain', stagedFile.name)
  }

  const handleS3DragOver = (event: DragEvent<HTMLElement>, target: string) => {
    event.preventDefault()
    if (!Array.from(event.dataTransfer.types).includes('application/x-dataflow-staged-file')) return
    event.dataTransfer.dropEffect = 'copy'
    setS3DropTarget(target)
  }

  const handleS3DragLeave = (event: DragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setS3DropTarget(null)
  }

  const handleS3Drop = (event: DragEvent<HTMLElement>, destination: string | null) => {
    event.preventDefault()
    setS3DropTarget(null)
    const name = event.dataTransfer.getData('application/x-dataflow-staged-file')
    if (!name) return
    const stagedFile = stagedFiles.find((file) => file.name === name)
    if (!stagedFile) {
      setS3Status('That file is no longer in the local staging area.')
      return
    }
    if (isUploadingToS3) {
      setS3Status('Wait for the current S3 upload to finish before dropping another file.')
      return
    }
    void uploadStagedFileToS3(stagedFile, destination)
  }

  const deleteS3File = async (file: S3File) => {
    if (!window.confirm(`Delete ${file.key} permanently from the S3 bucket?`)) return

    const tokenSession = getCognitoTokenSession()
    if (!tokenSession?.idToken) {
      await beginCognitoSignIn()
      return
    }

    setDeletingS3Key(file.key)
    setS3Errors([])
    setS3Status(`Deleting ${file.key}…`)

    try {
      const bucket = import.meta.env.VITE_AWS_S3_BUCKET as string | undefined
      if (!bucket) throw new Error('Set VITE_AWS_S3_BUCKET in .env.')
      const client = createBrowserS3Client(tokenSession.idToken)
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: file.key }))
      setS3Files((files) => files.filter((item) => item.key !== file.key))
      setS3Status(`${file.key} deleted from the S3 bucket.`)
    } catch (error) {
      setS3Status(error instanceof Error ? error.message : 'Could not delete the S3 object.')
    } finally {
      setDeletingS3Key(null)
    }
  }

  useEffect(() => {
    const pending = resumeS3UploadRef.current
    if (!pending || !cognitoToken || !hasLoadedStagedFiles) return
    const stagedFile = stagedFiles.find((file) => file.name === pending.name)
    resumeS3UploadRef.current = null
    if (stagedFile) void uploadStagedFileRef.current(stagedFile, pending.destination)
    else setS3Status(`Could not resume the upload: ${pending.name} is no longer staged.`)
  }, [cognitoToken, stagedFiles, hasLoadedStagedFiles])

  useEffect(() => {
    const query = new URLSearchParams(window.location.search)
    const code = query.get('code')
    const oauthError = query.get('error_description') ?? query.get('error')
    if (!code && !oauthError) return

    const completeSignIn = async () => {
      const savedPkce = sessionStorage.getItem(COGNITO_PKCE_KEY)
      const expected = savedPkce ? JSON.parse(savedPkce) as { verifier: string; state: string } : null
      const returnedState = query.get('state')
      const domain = import.meta.env.VITE_COGNITO_DOMAIN as string | undefined
      const clientId = import.meta.env.VITE_COGNITO_CLIENT_ID as string | undefined
      const redirectUri = (import.meta.env.VITE_COGNITO_REDIRECT_URI as string | undefined)
        || `${window.location.origin}${window.location.pathname}`
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.hash}`)

      if (oauthError) {
        setS3Status(`AWS sign-in failed: ${oauthError}`)
        sessionStorage.removeItem(COGNITO_PENDING_UPLOAD_KEY)
        sessionStorage.removeItem(COGNITO_PKCE_KEY)
        return
      }
      if (!expected || !returnedState || returnedState !== expected.state || !domain || !clientId) {
        setS3Status('Could not verify the AWS sign-in response. Please try the file drop again.')
        sessionStorage.removeItem(COGNITO_PENDING_UPLOAD_KEY)
        sessionStorage.removeItem(COGNITO_PKCE_KEY)
        return
      }

      try {
        const tokenUrl = new URL('/oauth2/token', domain.startsWith('http') ? domain : `https://${domain}`)
        const response = await fetch(tokenUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: clientId,
            code: code ?? '',
            redirect_uri: redirectUri,
            code_verifier: expected.verifier,
          }),
        })
        const result = await response.json() as {
          access_token?: string
          id_token?: string
          expires_in?: number
          error_description?: string
        }
        if (!response.ok || !result.access_token || !result.id_token) {
          throw new Error(result.error_description ?? 'Cognito did not return access and ID tokens.')
        }

        const tokenSession = {
          accessToken: result.access_token,
          idToken: result.id_token ?? '',
          expiresAt: Date.now() + Math.max((result.expires_in ?? 3600) - 30, 60) * 1000,
        }
        sessionStorage.setItem(COGNITO_TOKEN_KEY, JSON.stringify(tokenSession))
        sessionStorage.removeItem(COGNITO_PKCE_KEY)
        setCognitoToken(tokenSession)

        const pendingUploadText = sessionStorage.getItem(COGNITO_PENDING_UPLOAD_KEY)
        const pendingUpload = pendingUploadText
          ? JSON.parse(pendingUploadText) as { name: string; destination: string | null }
          : null
        sessionStorage.removeItem(COGNITO_PENDING_UPLOAD_KEY)
        resumeS3UploadRef.current = pendingUpload
        await refreshS3Files()
      } catch (error) {
        setS3Status(error instanceof Error ? `AWS sign-in failed: ${error.message}` : 'AWS sign-in failed.')
        sessionStorage.removeItem(COGNITO_PKCE_KEY)
        sessionStorage.removeItem(COGNITO_PENDING_UPLOAD_KEY)
      }
    }

    void completeSignIn()
  }, [])

  const parseFile = async (file: File) => {
    const buffer = await file.arrayBuffer()
    const parsed = XLSX.read(buffer, { type: 'array', cellDates: true })
    const sheets: Record<string, SheetRow[]> = {}

    parsed.SheetNames.forEach((sheetName) => {
      const sheet = parsed.Sheets[sheetName]
      sheets[sheetName] = XLSX.utils.sheet_to_json<SheetRow>(sheet, {
        defval: '',
        raw: false,
      })
    })

    setWorkbook({
      name: file.name,
      size: file.size,
      sheetNames: parsed.SheetNames,
      sheets,
    })
    setActiveSheet(parsed.SheetNames[0] ?? '')
    setSearch('')
  }

  const openStagedFile = async (stagedFile: StagedFile) => {
    setStagingStatus(`Opening ${stagedFile.name}…`)
    try {
      const response = await fetch(`/api/staged-files/${encodeURIComponent(stagedFile.name)}`)
      if (!response.ok) throw new Error('Could not read that staged file.')
      const file = new File([await response.blob()], stagedFile.name)
      await parseFile(file)
      setStagingStatus('')
    } catch (error) {
      setStagingStatus(error instanceof Error ? error.message : 'Could not open staged file.')
    }
  }

  const stageFiles = async (files: FileList | File[]) => {
    const selectedFiles = Array.from(files)
    if (!selectedFiles.length) return

    setIsStaging(true)
    setStagingStatus(`Staging ${selectedFiles.length} file${selectedFiles.length === 1 ? '' : 's'}…`)
    const errors: string[] = []

    for (const file of selectedFiles) {
      const extension = file.name.split('.').pop()?.toLowerCase()
      if (!extension || !['xlsx', 'xls', 'csv'].includes(extension)) {
        errors.push(`${file.name}: unsupported format`)
        continue
      }
      if (file.size > 50 * 1024 * 1024) {
        errors.push(`${file.name}: exceeds 50 MB`)
        continue
      }

      try {
        const response = await fetch('/api/staged-files', {
          method: 'POST',
          headers: { 'X-Staged-File-Name': encodeURIComponent(file.name) },
          body: file,
        })
        if (!response.ok) {
          const result = await response.json() as { error?: string }
          errors.push(`${file.name}: ${result.error ?? 'could not stage file'}`)
        }
      } catch {
        errors.push(`${file.name}: staging service unavailable`)
      }
    }

    await refreshStagedFiles()
    setIsStaging(false)
    setStagingStatus(errors.length ? errors.join(' · ') : `${selectedFiles.length} file${selectedFiles.length === 1 ? '' : 's'} staged successfully.`)
  }

  const unstageFile = async (stagedFile: StagedFile) => {
    if (!window.confirm(`Remove ${stagedFile.name} from the staged directory?`)) return
    try {
      const response = await fetch(`/api/staged-files/${encodeURIComponent(stagedFile.name)}`, { method: 'DELETE' })
      if (!response.ok) throw new Error('Could not remove the staged file.')
      setStagedFiles((files) => files.filter((file) => file.name !== stagedFile.name))
      if (workbook?.name === stagedFile.name) {
        setWorkbook(null)
        setActiveSheet('')
      }
      setStagingStatus(`${stagedFile.name} removed from staging.`)
    } catch (error) {
      setStagingStatus(error instanceof Error ? error.message : 'Could not unstage file.')
    }
  }

  const handleStageSelection = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files) void stageFiles(event.target.files)
    event.target.value = ''
  }

  const rows = useMemo(
    () => workbook && activeSheet ? workbook.sheets[activeSheet] ?? [] : [],
    [workbook, activeSheet],
  )

  const filteredRows = useMemo(() => {
    if (!search.trim()) return rows
    const needle = search.toLowerCase()
    return rows.filter((row) =>
      Object.values(row).some((value) => String(value ?? '').toLowerCase().includes(needle)),
    )
  }, [rows, search])

  const columns = useMemo(() => {
    if (!rows.length) return []
    const result: string[] = []
    rows.slice(0, 500).forEach((row) => {
      Object.keys(row).forEach((key) => {
        if (!result.includes(key)) result.push(key)
      })
    })
    return result
  }, [rows])

  const s3FolderNames = useMemo(
    () => Array.from(new Set([
      'customer',
      'marketing',
      'products',
      ...s3Files.map((file) => file.folder).filter(Boolean),
    ])),
    [s3Files],
  )

  const renderS3File = (file: S3File) => (
    <div className="s3-file-row" key={file.key}>
      <FileSpreadsheet size={16} />
      <span title={file.key}>{file.name}</span>
      <small>{formatFileSize(file.size)}</small>
      <button
        className="s3-delete-button"
        onClick={() => void deleteS3File(file)}
        disabled={deletingS3Key !== null}
        title={`Delete ${file.key}`}
        aria-label={`Delete ${file.key} from S3`}
      >
        {deletingS3Key === file.key ? <LoaderCircle className="spinner" size={14} /> : <Trash2 size={14} />}
      </button>
    </div>
  )

  const exportToCsv = () => {
    if (!filteredRows.length) return
    const worksheet = XLSX.utils.json_to_sheet(filteredRows)
    const csv = XLSX.utils.sheet_to_csv(worksheet)
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${activeSheet || 'dataset'}-export.csv`
    link.click()
    URL.revokeObjectURL(url)
  }

  if (view === 'login') {
    return (
      <main className="auth-page">
        <section className="auth-brand-panel">
          <button className="brand brand-light" onClick={() => setView('landing')}>
            <span className="brand-mark"><Layers3 size={20} /></span>
            <span>DataFlow</span>
          </button>
          <div className="auth-quote">
            <div className="quote-icon"><BarChart3 size={28} /></div>
            <h2>Turn raw data into reliable decisions.</h2>
            <p>One secure workspace for ingesting, previewing, and preparing your data pipeline.</p>
          </div>
          <span className="auth-copyright">© 2026 DataFlow</span>
        </section>

        <section className="auth-form-panel">
          <button className="back-link" onClick={() => setView('landing')}>← Back to home</button>
          <form className="login-card" onSubmit={handleLogin}>
            <div className="login-heading">
              <div className="login-icon"><LockKeyhole size={22} /></div>
              <h1>Welcome back</h1>
              <p>Sign in to access the admin workspace</p>
            </div>

            {loginError && <div className="login-error"><X size={16} />{loginError}</div>}

            <label>
              <span>Username</span>
              <div className="input-wrap">
                <User size={18} />
                <input
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  placeholder="Enter your username"
                  autoComplete="username"
                  required
                />
              </div>
            </label>

            <label>
              <span>Password</span>
              <div className="input-wrap">
                <LockKeyhole size={18} />
                <input
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="Enter your password"
                  autoComplete="current-password"
                  required
                />
              </div>
            </label>

            <button className="login-button" type="submit">
              Sign in <ArrowRight size={18} />
            </button>
            <div className="demo-credentials">
              <ShieldCheck size={16} />
              <span>Demo: <strong>admin</strong> / <strong>Masterbox!12</strong></span>
            </div>
          </form>
        </section>
      </main>
    )
  }

  if (view === 'dashboard' && isAuthenticated) {
    return (
      <main className="dashboard-page">
        <aside className="sidebar">
          <button className="brand" onClick={() => setView('landing')}>
            <span className="brand-mark"><Layers3 size={20} /></span>
            <span>DataFlow</span>
          </button>
          <nav>
            <button className="nav-item active"><BarChart3 size={19} /><span>Overview</span></button>
            <button className="nav-item" onClick={() => stageInputRef.current?.click()}><FolderInput size={19} /><span>Stage data</span></button>
          </nav>
          <div className="sidebar-footer">
            <div className="admin-avatar">A</div>
            <div className="admin-info"><strong>Administrator</strong><span>System Admin</span></div>
            <button className="icon-button" title="Sign out" onClick={logout}><LogOut size={17} /></button>
          </div>
        </aside>

        <section className="dashboard-content">
          <header className="dashboard-header">
            <div>
              <p className="eyebrow">DATA WORKSPACE</p>
              <h1>Admin Dashboard</h1>
            </div>
            <div className="dashboard-header-actions">
              <button className="header-logout" onClick={logout}><LogOut size={17} /> Sign out</button>
              <button className="primary-button" onClick={() => stageInputRef.current?.click()}>
                <FolderInput size={18} /> Stage files
              </button>
            </div>
            <input
              ref={stageInputRef}
              className="hidden-input"
              type="file"
              accept=".xlsx,.xls,.csv"
              onChange={handleStageSelection}
              multiple
            />
          </header>

          <div className="staging-layout">
            <section className="staging-panel">
              <div className="staging-panel-heading">
                <div><p className="eyebrow">LOCAL WORKSPACE</p><h2>Staged files</h2></div>
                <span className="staged-count">{stagedFiles.length}</span>
              </div>
              <button
                className={`stage-zone ${isDragActive ? 'drag-active' : ''}`}
                onClick={() => stageInputRef.current?.click()}
                onDragOver={(event) => { event.preventDefault(); setIsDragActive(true) }}
                onDragLeave={() => setIsDragActive(false)}
                onDrop={(event) => {
                  event.preventDefault()
                  setIsDragActive(false)
                  void stageFiles(event.dataTransfer.files)
                }}
                disabled={isStaging}
              >
                <span className="stage-icon"><FolderInput size={25} /></span>
                <strong>{isStaging ? 'Staging files…' : 'Stage files locally'}</strong>
                <small>Drop multiple Excel or CSV files, or browse</small>
                <small>XLSX, XLS or CSV · Up to 50 MB each</small>
              </button>

              {stagingStatus && <p className="staging-status" role="status">{stagingStatus}</p>}

              <div className="staged-list">
                {stagedFiles.length ? stagedFiles.map((stagedFile) => (
                  <article
                    className={`staged-file ${workbook?.name === stagedFile.name ? 'selected' : ''} ${isUploadingToS3 ? 'upload-disabled' : ''}`}
                    key={stagedFile.name}
                    draggable={!isUploadingToS3}
                    onDragStart={(event) => handleStagedFileDragStart(event, stagedFile)}
                    title="Drag this file to an S3 bucket destination"
                  >
                    <span className="staged-file-icon"><FileSpreadsheet size={19} /></span>
                    <button className="staged-file-main" onClick={() => void openStagedFile(stagedFile)} title={`Preview ${stagedFile.name}`}>
                      <strong>{stagedFile.name}</strong>
                      <small>{formatFileSize(stagedFile.size)} · {new Date(stagedFile.modifiedAt).toLocaleString()}</small>
                    </button>
                    <button className="unstage-button" onClick={() => void unstageFile(stagedFile)} aria-label={`Unstage ${stagedFile.name}`} title="Unstage file">
                      <X size={17} />
                    </button>
                  </article>
                )) : (
                  <div className="no-staged-files"><FolderInput size={22} /><span>No files staged yet</span></div>
                )}
              </div>
            </section>

            <section className="staged-preview">
              {!workbook ? (
                <div className="preview-placeholder"><Eye size={27} /><h2>Choose a staged file</h2><p>Preview staged spreadsheet contents here.</p></div>
              ) : (
            <div className="data-workspace">
              <div className="file-summary">
                <div className="file-type"><FileSpreadsheet size={24} /></div>
                <div className="file-details">
                  <strong>{workbook.name}</strong>
                  <span>{formatFileSize(workbook.size)} · {workbook.sheetNames.length} sheet{workbook.sheetNames.length !== 1 ? 's' : ''}</span>
                </div>
                <button className="replace-button" onClick={() => stageInputRef.current?.click()}>Stage more</button>
              </div>

              <div className="sheet-tabs">
                {workbook.sheetNames.map((sheetName) => (
                  <button
                    key={sheetName}
                    className={activeSheet === sheetName ? 'active' : ''}
                    onClick={() => { setActiveSheet(sheetName); setSearch('') }}
                  >
                    {sheetName}
                  </button>
                ))}
              </div>

              <div className="table-card">
                <div className="table-toolbar">
                  <div>
                    <strong>Data preview</strong>
                    <span>{filteredRows.length.toLocaleString()} of {rows.length.toLocaleString()} rows</span>
                  </div>
                  <div className="table-actions">
                    <div className="search-box">
                      <Search size={17} />
                      <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search data..." />
                    </div>
                    <button className="export-button" onClick={exportToCsv} disabled={!filteredRows.length}>
                      <Download size={17} /> Export CSV
                    </button>
                  </div>
                </div>

                {columns.length ? (
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th className="row-number">#</th>
                          {columns.map((column) => <th key={column}>{column}</th>)}
                        </tr>
                      </thead>
                      <tbody>
                        {filteredRows.slice(0, 500).map((row, index) => (
                          <tr key={index}>
                            <td className="row-number">{index + 1}</td>
                            {columns.map((column) => <td key={column}>{String(row[column] ?? '')}</td>)}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="empty-table">This sheet has no tabular data.</div>
                )}

                {filteredRows.length > 500 && (
                  <div className="table-footer">Showing the first 500 rows for fast browser preview.</div>
                )}
              </div>
            </div>
              )}
            </section>
          </div>

          <section className="s3-bucket-panel">
            <div className="s3-panel-heading">
              <div><p className="eyebrow">CLOUD STORAGE</p><h2>Uploaded on S3 bucket</h2></div>
              <button className="s3-refresh-button" onClick={() => void refreshS3Files()} disabled={isUploadingToS3}>
                Refresh
              </button>
            </div>
            {s3Status && <p className={`s3-status ${s3Errors.length ? 'has-errors' : ''}`} role="status">{s3Status}</p>}
            {s3Errors.length > 0 && (
              <ul className="s3-errors">
                {s3Errors.map((result) => <li key={result.name}><strong>{result.name}</strong>: {result.message}</li>)}
              </ul>
            )}
            <p className="s3-drop-hint">Drag one staged file onto the bucket root or a folder to upload it there.</p>
            <div className="s3-folder-grid">
              <section
                className={`s3-folder s3-drop-target ${s3DropTarget === 'root' ? 'drop-active' : ''}`}
                onDragOver={(event) => handleS3DragOver(event, 'root')}
                onDragLeave={handleS3DragLeave}
                onDrop={(event) => handleS3Drop(event, null)}
              >
                <h3><FolderInput size={16} /> Bucket root <span>{s3Files.filter((file) => !file.folder).length}</span></h3>
                {s3Files.filter((file) => !file.folder).length
                  ? s3Files.filter((file) => !file.folder).map(renderS3File)
                  : <p className="s3-empty-folder">Drop a staged file here to save it at the bucket root</p>}
              </section>
              {s3FolderNames.map((folder) => {
                const folderFiles = s3Files.filter((file) => file.folder === folder)
                return (
                  <section
                    className={`s3-folder s3-drop-target ${s3DropTarget === folder ? 'drop-active' : ''}`}
                    key={folder}
                    onDragOver={(event) => handleS3DragOver(event, folder)}
                    onDragLeave={handleS3DragLeave}
                    onDrop={(event) => handleS3Drop(event, folder)}
                  >
                    <h3><FolderInput size={16} /> {folder}/ <span>{folderFiles.length}</span></h3>
                    {folderFiles.length
                      ? folderFiles.map(renderS3File)
                      : <p className="s3-empty-folder">Drop a staged file here to upload into {folder}/</p>}
                  </section>
                )
              })}
            </div>
          </section>
        </section>
      </main>
    )
  }

  return (
    <main className="landing-page">
      <nav className="top-nav">
        <button className="brand" onClick={() => setView('landing')}>
          <span className="brand-mark"><Layers3 size={20} /></span>
          <span>DataFlow</span>
        </button>
        <button className="mobile-menu" onClick={() => setIsMenuOpen(!isMenuOpen)} aria-label="Toggle menu">
          {isMenuOpen ? <X size={22} /> : <Menu size={22} />}
        </button>
        <div className={`nav-links ${isMenuOpen ? 'open' : ''}`}>
          <a href="#platform">Platform</a>
          <a href="#solutions">Solutions</a>
          <a href="#about">About</a>
          <button className="nav-login" onClick={() => setView(isAuthenticated ? 'dashboard' : 'login')}>
            {isAuthenticated ? 'Open dashboard' : 'Admin login'}
          </button>
        </div>
      </nav>

      <section className="hero-section">
        <div className="hero-copy">
          <div className="status-pill"><span></span> ETL WORKSPACE ONLINE</div>
          <h1>From raw data to <em>clear insights.</em></h1>
          <p>Stage, inspect, and prepare spreadsheet data in one secure browser workspace built for modern data teams.</p>
          <div className="hero-actions">
            <button className="hero-primary" onClick={() => setView(isAuthenticated ? 'dashboard' : 'login')}>
              {isAuthenticated ? 'Open dashboard' : 'Open dashboard'} <ArrowRight size={18} />
            </button>
            <a className="hero-secondary" href="#platform">Explore platform</a>
          </div>
          <div className="trust-row">
            <span><Check size={15} /> Browser preview</span>
            <span><Check size={15} /> Multiple formats</span>
            <span><Check size={15} /> Secure access</span>
          </div>
        </div>

        <div className="hero-visual" id="platform">
          <div className="visual-grid"></div>
          <div className="pipeline-card">
            <div className="pipeline-top">
              <span><span className="live-dot"></span> Pipeline status</span>
              <strong>Live</strong>
            </div>
            <div className="pipeline-flow">
              <div className="flow-node"><FolderInput size={20} /><span>Excel</span></div>
              <div className="flow-line"><i></i></div>
              <div className="flow-node central"><Zap size={20} /><span>Transform</span></div>
              <div className="flow-line"><i></i></div>
              <div className="flow-node"><BarChart3 size={20} /><span>Insights</span></div>
            </div>
            <div className="mini-chart">
              {[42, 58, 49, 68, 61, 82, 76, 93].map((height, index) => (
                <span key={index} style={{ height: `${height}%` }}></span>
              ))}
            </div>
            <div className="pipeline-footer"><span>Rows processed</span><strong>24,812</strong></div>
          </div>
        </div>
      </section>

      <section className="value-strip" id="solutions">
        <article><span>01</span><div><strong>Stage</strong><p>Bring raw Excel and CSV files into the local staging area.</p></div></article>
        <article><span>02</span><div><strong>Inspect</strong><p>Review sheets, headers, and rows instantly.</p></div></article>
        <article><span>03</span><div><strong>Prepare</strong><p>Search and export clean data for the next step.</p></div></article>
      </section>

      <footer className="landing-footer" id="about">
        <span>© 2026 DataFlow</span>
        <span>Built for dependable data operations</span>
      </footer>
    </main>
  )
}

export default App
