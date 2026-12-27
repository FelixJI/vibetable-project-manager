function Get-QualificationModelPlan($Expected,[string[]]$Texts) {
  if(-not $Expected.exactModel -or $Expected.kind -ne 'model' -or $Expected.pluginId -ne 'pmvt.project-manager'){throw 'Wrong closed qualification model identity'}
  $lines=@($Texts|Where-Object {$_})
  $bindings=[ordered]@{}
  $heads=@()
  foreach($entity in $Expected.model.entities){
    $pattern='^'+[regex]::Escape([string]$entity.label)+' → (\S+)$'
    $indexes=@(for($i=0;$i -lt $lines.Count;$i++){if($lines[$i] -match $pattern){$i}})
    if($indexes.Count -ne 1){throw "Exact native table missing/ambiguous: $($entity.key)"}
    $heads+=@{entity=$entity;index=$indexes[0];target=([regex]::Match($lines[$indexes[0]],$pattern)).Groups[1].Value}
  }
  $heads=@($heads|Sort-Object {[int]$_.index})
  if((@($heads|ForEach-Object {$_.entity.key}) -join ',') -ne (@($Expected.model.entities|ForEach-Object {$_.key}) -join ',')){throw ("Native model table order differs from the complete declaration: actual="+(@($heads|ForEach-Object {$_.entity.key}) -join ',')+" expected="+(@($Expected.model.entities|ForEach-Object {$_.key}) -join ','))}
  for($i=0;$i -lt $heads.Count;$i++){
    $head=$heads[$i];$entity=$head.entity
    $last=if($i+1 -lt $heads.Count){$heads[$i+1].index-1}else{$lines.Count-1}
    $section=@($lines[($head.index+1)..$last])
    $old=$Expected.previousBindings.($entity.key)
    if($old -and $head.target -cne $old.tableId){throw "Old canonical table changed in native plan: $($entity.key)"}
    $operations=@($entity.operations|ForEach-Object {switch($_){'read'{'读取'}'query'{'查询'}'create'{'新增记录'}'update'{'修改记录'}'delete'{'删除记录'}default{throw 'Unknown native model operation'}}})
    if(@($section|Where-Object {$_ -ceq ('允许操作：'+($operations -join '、'))}).Count -ne 1){throw 'Native operation grant differs from the declaration'}
    $fieldLines=@($section|Where-Object {$_ -cmatch '^\s*.+ · .+ → \S+$'})
    if($fieldLines.Count -ne $entity.fields.Count){throw 'Native plan has missing or extra field lines'}
    $fields=[ordered]@{}
    foreach($field in $entity.fields){
      $type=[string]$field.type
      if($field.precision){$type+=if($field.precision -eq 'integer'){'（整数）'}else{'（64 位浮点）'}}
      if($field.file){
        if($field.file.maxFiles -ne 1 -or @($field.file.allowedMimeTypes).Count -ne 1){throw 'Unsupported declared archive policy'}
        $type+="（签发归档，限 1 份，最多 $($field.file.maxBytesPerFile) 字节，$($field.file.allowedMimeTypes[0])）"
      }
      if($field.relation){$type+=" → $($field.relation.entity).$($field.relation.field)（$($field.relation.cardinality)）"}
      $pattern='^\s*'+[regex]::Escape([string]$field.label+' · '+$type)+' → (\S+)$'
      $matches=@($section|Where-Object {$_ -cmatch $pattern})
      if($matches.Count -ne 1){throw "Native field/type/relationship missing or ambiguous: $($entity.key).$($field.key)"}
      $id=([regex]::Match($matches[0],$pattern)).Groups[1].Value
      if($old -and $old.fields.($field.key) -and $id -cne $old.fields.($field.key)){throw 'Old canonical field changed in native plan'}
      $fields[$field.key]=$id
    }
    $bindings[$entity.key]=@{tableId=$head.target;fields=$fields}
  }
  return @{modelId=$Expected.model.modelId;version=$Expected.model.version;bindings=$bindings}
}
