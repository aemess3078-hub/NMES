"use client"

import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"

interface ReasonDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: string
  placeholder?: string
  confirmLabel?: string
  /** 확정 시 사유를 넘긴다. 오류 문구를 돌려주면 대화상자를 닫지 않고 그 문구를 보여 준다. */
  onConfirm: (reason: string) => Promise<string | null | void> | string | null | void
}

/** 브라우저 기본 prompt() 를 대신하는 사유 입력 대화상자(필수 입력, 오류는 인라인 표시). */
export function ReasonDialog({ open, onOpenChange, title, description, placeholder = "사유를 입력해 주세요", confirmLabel = "확인", onConfirm }: ReasonDialogProps) {
  const [reason, setReason] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  useEffect(() => {
    if (open) {
      setReason("")
      setError(null)
      setPending(false)
    }
  }, [open])

  async function submit() {
    const text = reason.trim()
    if (!text) {
      setError("사유를 입력해 주세요.")
      return
    }
    setPending(true)
    try {
      const message = await onConfirm(text)
      if (message) {
        setError(message)
        return
      }
      onOpenChange(false)
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (pending ? undefined : onOpenChange(next))}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="text-[18px]">{title}</DialogTitle>
          {description && <DialogDescription className="text-[14px] leading-relaxed">{description}</DialogDescription>}
        </DialogHeader>
        <Textarea
          value={reason}
          onChange={(e) => { setReason(e.target.value); setError(null) }}
          placeholder={placeholder}
          aria-label="사유"
          rows={3}
          className="text-[14px]"
          autoFocus
        />
        {error && <p role="alert" className="text-[13px] text-destructive">{error}</p>}
        <DialogFooter className="gap-2">
          <Button type="button" variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>취소</Button>
          <Button type="button" disabled={pending} onClick={submit}>{pending ? "처리 중…" : confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
