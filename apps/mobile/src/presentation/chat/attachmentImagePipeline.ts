export function isImagePickedFile(picked: {
  readonly name: string
  readonly mimeType: string
}): boolean {
  if (picked.mimeType.trim().toLowerCase().startsWith('image/')) return true
  const name = picked.name.trim().toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot > 0 && ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'heif', 'avif', 'bmp'].includes(name.slice(dot + 1))
}
