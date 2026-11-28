import type * as React from 'react';
import { BookOpenIcon } from 'lucide-react';
import { KnowledgeSettings } from '@/KnowledgeSettings';
import { PageHeader } from '@/components/PageHeader';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import type { Status } from '@/api';

export interface KnowledgePageViewProps {
  status: Status;
  busy: string;
}

const CAPABILITY_PILLS = [
  { title: '双路混合检索', detail: '中文词级切分 + 本机向量重排' },
  { title: '高置信 FAQ 直出', detail: '标准问答可免调模型直接引用' },
  { title: '风格人格独立发布', detail: '支持版本草稿编辑、对比与回滚' },
  { title: '零外发试聊对比', detail: '沙盒实测召回片段与语气契合度' },
];

export function KnowledgePageView({
  status,
  busy,
}: KnowledgePageViewProps): React.ReactElement {
  return (
    <div className="mx-auto max-w-[1240px] space-y-5 px-6 py-5">
      <PageHeader
        title="知识库与人格"
        description="维护本地事实知识、采纳聊天表达样本、发布或回退回复人格，并在零外发沙盒中试聊对比"
        actions={
          <Badge variant={status.account ? 'success' : 'secondary'}>
            <BookOpenIcon />
            {status.account ? '已绑定本地账号' : '尚未核验账号'}
          </Badge>
        }
      />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {CAPABILITY_PILLS.map(item => (
          <Card key={item.title} className="p-3.5">
            <div className="text-xs font-semibold text-foreground">{item.title}</div>
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
              {item.detail}
            </p>
          </Card>
        ))}
      </div>

      <KnowledgeSettings
        key={status.account?.id ?? 'unbound'}
        accountId={status.account?.id ?? null}
        disabled={!!busy}
      />
    </div>
  );
}
