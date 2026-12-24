import { useState } from 'react';
import type { ReactNode } from 'react';

import { Alert, AlertDescription, AlertTitle } from './ui/alert.tsx';
import { Avatar, AvatarFallback } from './ui/avatar.tsx';
import { Badge } from './ui/badge.tsx';
import { Bubble, BubbleContent } from './ui/bubble.tsx';
import { Button } from './ui/button.tsx';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card.tsx';
import { Checkbox } from './ui/checkbox.tsx';
import { uiScope } from './ui/class-names.ts';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible.tsx';
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList } from './ui/combobox.tsx';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from './ui/context-menu.tsx';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from './ui/dialog.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from './ui/dropdown-menu.tsx';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from './ui/empty.tsx';
import { Field, FieldDescription, FieldError, FieldLabel } from './ui/field.tsx';
import { Input } from './ui/input.tsx';
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from './ui/item.tsx';
import { Message, MessageAvatar, MessageContent, MessageHeader } from './ui/message.tsx';
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from './ui/popover.tsx';
import { Progress, ProgressLabel, ProgressValue } from './ui/progress.tsx';
import { QueryAndParts } from './ui/query-and-parts.tsx';
import { RadioGroup, RadioGroupItem } from './ui/radio-group.tsx';
import { SearchInput } from './ui/search-input.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select.tsx';
import { Separator } from './ui/separator.tsx';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from './ui/sheet.tsx';
import { Skeleton } from './ui/skeleton.tsx';
import { Slider } from './ui/slider.tsx';
import { Switch } from './ui/switch.tsx';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableSortButton } from './ui/table.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs.tsx';
import { Textarea } from './ui/textarea.tsx';
import { Toaster, toast } from './ui/toast.tsx';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/tooltip.tsx';

// Only class names the parts themselves use: styles are made for the words in ui/ and nowhere else (ui/ui.css).
const row = 'flex flex-wrap items-center gap-2';
const column = 'flex w-full flex-col gap-4';

const people = ['王小明', '陳小華', '林小美'];
const sizes = ['小', '中', '大', '特大'];
const sizeName = (_: string, stop: number) => sizes[stop] ?? '';

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card aria-label={title} role="region" className="flex flex-col gap-4 p-4">
      <CardHeader><CardTitle>{title}</CardTitle></CardHeader>
      <CardContent className={column}>{children}</CardContent>
    </Card>
  );
}

function Search() {
  const [wanted, setWanted] = useState('');
  const found = people.filter((name) => name.includes(wanted));
  return (
    <>
      <SearchInput aria-label="找人" value={wanted} onChange={(event) => { setWanted(event.target.value); }} />
      <ul aria-label="找到的人" className={row}>{found.map((name) => <li key={name}>{name}</li>)}</ul>
    </>
  );
}

function SizeSlider() {
  const [size, setSize] = useState(1);
  const [kept, setKept] = useState(1);
  return (
    <>
      <Slider
        aria-label="大小" min={0} max={3} step={1} value={size} variant="steps" getAriaValueText={sizeName}
        onValueChange={(next) => { setSize(typeof next === 'number' ? next : 0); }}
        onValueCommitted={(next) => { setKept(typeof next === 'number' ? next : 0); }}
      />
      <p role="status">已存的大小：{sizes[kept]}</p>
    </>
  );
}

/** Every shared part on one page, with made-up words. Only parts/index.html draws it (mock-parts-page.tsx). */
export function MockParts() {
  return (
    <QueryAndParts>
      <TooltipProvider delay={0}>
        <Toaster>
          <main className={uiScope}>
            <div className="flex w-full flex-col gap-4 p-4">
              <h1 className="font-heading font-medium text-base">畫面元件（假資料）</h1>

              <Group title="按鈕">
                <div className={row}>
                  <Button>儲存</Button>
                  <Button variant="outline">取消</Button>
                  <Button variant="secondary">預覽</Button>
                  <Button variant="ghost">略過</Button>
                  <Button variant="destructive">刪除</Button>
                  <Button variant="link">看說明</Button>
                  <Button disabled>不能按</Button>
                </div>
              </Group>

              <Group title="欄位">
                <Field>
                  <FieldLabel htmlFor="parts-name">名稱</FieldLabel>
                  <Input id="parts-name" defaultValue="週報" />
                  <FieldDescription>大家會看到這個名稱。</FieldDescription>
                </Field>
                <Field data-invalid="true">
                  <FieldLabel htmlFor="parts-note">說明</FieldLabel>
                  <Textarea id="parts-note" aria-invalid="true" />
                  <FieldError>請填說明。</FieldError>
                </Field>
                <Search />
                <Field orientation="horizontal">
                  <Checkbox id="parts-check" defaultChecked />
                  <FieldLabel htmlFor="parts-check">寄通知給我</FieldLabel>
                </Field>
                <Field orientation="horizontal">
                  <Switch id="parts-switch" />
                  <FieldLabel htmlFor="parts-switch">每天提醒</FieldLabel>
                </Field>
                <RadioGroup aria-label="多久一次" defaultValue="day">
                  <Field orientation="horizontal">
                    <RadioGroupItem id="parts-day" value="day" />
                    <FieldLabel htmlFor="parts-day">每天</FieldLabel>
                  </Field>
                  <Field orientation="horizontal">
                    <RadioGroupItem id="parts-week" value="week" />
                    <FieldLabel htmlFor="parts-week">每週</FieldLabel>
                  </Field>
                </RadioGroup>
                <Select defaultValue="王小明">
                  <SelectTrigger aria-label="負責人"><SelectValue /></SelectTrigger>
                  <SelectContent>{people.map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}</SelectContent>
                </Select>
                <Combobox items={people}>
                  <ComboboxInput aria-label="加入的人" placeholder="輸入名字" />
                  <ComboboxContent>
                    <ComboboxEmpty>找不到這個人。</ComboboxEmpty>
                    <ComboboxList>{(name: string) => <ComboboxItem key={name} value={name}>{name}</ComboboxItem>}</ComboboxList>
                  </ComboboxContent>
                </Combobox>
                <SizeSlider />
              </Group>

              <Group title="會打開的">
                <div className={row}>
                  <Dialog>
                    <DialogTrigger render={<Button variant="outline" />}>開對話框</DialogTrigger>
                    <DialogContent>
                      <DialogHeader>
                        <DialogTitle>改名稱</DialogTitle>
                        <DialogDescription>改完大家都會看到新名稱。</DialogDescription>
                      </DialogHeader>
                      <SearchInput aria-label="在對話框裡找" />
                    </DialogContent>
                  </Dialog>
                  <Sheet>
                    <SheetTrigger render={<Button variant="outline" />}>開側邊</SheetTrigger>
                    <SheetContent>
                      <SheetHeader>
                        <SheetTitle>詳細資料</SheetTitle>
                        <SheetDescription>這裡放一件事的細節。</SheetDescription>
                      </SheetHeader>
                    </SheetContent>
                  </Sheet>
                  <DropdownMenu>
                    <DropdownMenuTrigger render={<Button variant="outline" />}>開選單</DropdownMenuTrigger>
                    <DropdownMenuContent>
                      <DropdownMenuItem>複製</DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive">移除</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <Popover>
                    <PopoverTrigger render={<Button variant="outline" />}>開小視窗</PopoverTrigger>
                    <PopoverContent>
                      <PopoverTitle>誰看得到</PopoverTitle>
                      <PopoverDescription>只有你。</PopoverDescription>
                    </PopoverContent>
                  </Popover>
                  <Tooltip>
                    <TooltipTrigger render={<Button variant="outline" />}>看提示</TooltipTrigger>
                    <TooltipContent>這是提示</TooltipContent>
                  </Tooltip>
                  <Button variant="outline" onClick={() => { toast.add({ type: 'success', title: '已儲存', description: '名稱改好了。' }); }}>跳通知</Button>
                </div>
                <ContextMenu>
                  <ContextMenuTrigger><Item variant="outline"><ItemContent><ItemTitle>在這裡按右鍵</ItemTitle></ItemContent></Item></ContextMenuTrigger>
                  <ContextMenuContent><ContextMenuItem>改名</ContextMenuItem></ContextMenuContent>
                </ContextMenu>
                <Collapsible>
                  <CollapsibleTrigger render={<Button variant="ghost" />}>更多說明</CollapsibleTrigger>
                  <CollapsibleContent>收起來的說明。</CollapsibleContent>
                </Collapsible>
              </Group>

              <Group title="顯示">
                <div className={row}>
                  <Badge>預設</Badge>
                  <Badge variant="secondary">草稿</Badge>
                  <Badge variant="success">完成</Badge>
                  <Badge variant="warning">等你決定</Badge>
                  <Badge variant="destructive">失敗</Badge>
                </div>
                <Alert>
                  <AlertTitle>有新版本</AlertTitle>
                  <AlertDescription>重新整理就會用新版本。</AlertDescription>
                </Alert>
                <Alert variant="destructive">
                  <AlertTitle>沒有存成功</AlertTitle>
                  <AlertDescription>你寫的內容還在這一頁。</AlertDescription>
                </Alert>
                <Tabs defaultValue="open">
                  <TabsList><TabsTrigger value="open">進行中</TabsTrigger><TabsTrigger value="done">已完成</TabsTrigger></TabsList>
                  <TabsContent value="open">還有 3 件。</TabsContent>
                  <TabsContent value="done">做完 5 件。</TabsContent>
                </Tabs>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead aria-sort="ascending"><TableSortButton sort="ascending">名稱</TableSortButton></TableHead>
                      <TableHead>負責人</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    <TableRow><TableCell>月報</TableCell><TableCell>陳小華</TableCell></TableRow>
                    <TableRow><TableCell>週報</TableCell><TableCell>王小明</TableCell></TableRow>
                  </TableBody>
                </Table>
                <Item variant="outline">
                  <ItemContent>
                    <ItemTitle>整理會議記錄</ItemTitle>
                    <ItemDescription>今天下午三點前</ItemDescription>
                  </ItemContent>
                  <ItemActions><Button size="sm" variant="outline">打開</Button></ItemActions>
                </Item>
                <Progress value={40}><ProgressLabel>整理進度</ProgressLabel><ProgressValue /></Progress>
                <Separator />
                <Message>
                  <MessageAvatar><Avatar><AvatarFallback>王</AvatarFallback></Avatar></MessageAvatar>
                  <MessageContent>
                    <MessageHeader>王小明</MessageHeader>
                    <Bubble variant="muted"><BubbleContent>草稿好了，請看。</BubbleContent></Bubble>
                  </MessageContent>
                </Message>
                <Skeleton className="h-9 w-full" />
                <Empty>
                  <EmptyHeader><EmptyTitle>還沒有東西</EmptyTitle><EmptyDescription>新增後會出現在這裡。</EmptyDescription></EmptyHeader>
                </Empty>
              </Group>

              <CardDescription>這一頁只有假資料。</CardDescription>
            </div>
          </main>
        </Toaster>
      </TooltipProvider>
    </QueryAndParts>
  );
}
