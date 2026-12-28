import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { useOptionalToast } from '@renderer/components/ui/toast'
import { useOptionalT } from '@renderer/i18n/LocaleProvider'
import type { ImportEntity } from '@shared/ipc'
import { ChevronDown, FileSpreadsheet, FileText } from 'lucide-react'
import { useState } from 'react'
import { downloadCsvTemplate, downloadExcelTemplate, IMPORT_ENTITY_KEY } from './templateUtils'

interface TemplateDownloadButtonProps {
  entity: ImportEntity
  variant?: 'outline' | 'default' | 'secondary' | 'ghost'
  size?: 'default' | 'sm' | 'lg'
  className?: string
  showCsvOption?: boolean
}

export function TemplateDownloadButton({
  entity,
  variant = 'outline',
  size = 'default',
  className = '',
  showCsvOption = true,
}: TemplateDownloadButtonProps) {
  const t = useOptionalT()
  const toastCtx = useOptionalToast()
  const toast = toastCtx?.toast ?? null
  const [open, setOpen] = useState(false)
  const entityLabel = t(IMPORT_ENTITY_KEY[entity])

  const save = async (download: (e: ImportEntity) => Promise<boolean>) => {
    setOpen(false)
    try {
      return await download(entity)
    } catch {
      toast?.({
        variant: 'destructive',
        title: t('import.template.saveFailed'),
        description: t('import.template.saveFailedDesc'),
      })
      return false
    }
  }

  const handleDownloadExcel = async () => {
    if (!(await save(downloadExcelTemplate))) return
    toast?.({
      title: t('import.template.excelDownloaded'),
      description: t('import.template.excelDownloadedDesc', { entity: entityLabel }),
    })
  }

  const handleDownloadCsv = async () => {
    if (!(await save(downloadCsvTemplate))) return
    toast?.({
      title: t('import.template.csvDownloaded'),
      description: t('import.template.csvDownloadedDesc', { entity: entityLabel }),
    })
  }

  if (!showCsvOption) {
    return (
      <Button
        type="button"
        variant={variant}
        size={size}
        className={`gap-1.5 font-medium ${className}`}
        onClick={handleDownloadExcel}
        title={t('import.template.downloadXlsx')}
      >
        <FileSpreadsheet className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
        <span>{t('import.template.buttonXlsx')}</span>
      </Button>
    )
  }

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant={variant}
          size={size}
          className={`gap-1.5 font-medium ${className}`}
          title={t('import.template.download')}
        >
          <FileSpreadsheet className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
          <span>{t('import.template.button')}</span>
          <ChevronDown className="h-3.5 w-3.5 text-muted-foreground ml-0.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56 text-xs">
        <DropdownMenuItem onClick={handleDownloadExcel} className="cursor-pointer gap-2 py-2">
          <FileSpreadsheet className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
          <div className="flex flex-col">
            <span className="font-semibold text-foreground">{t('import.template.excel')}</span>
            <span className="text-[0.6875rem] text-muted-foreground">
              {t('import.template.excelHint')}
            </span>
          </div>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={handleDownloadCsv} className="cursor-pointer gap-2 py-2">
          <FileText className="h-4 w-4 text-blue-600 dark:text-blue-400" />
          <div className="flex flex-col">
            <span className="font-semibold text-foreground">{t('import.template.csv')}</span>
            <span className="text-[0.6875rem] text-muted-foreground">
              {t('import.template.csvHint')}
            </span>
          </div>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
