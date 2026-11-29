export type Review = {
  id: number
  state: string
  commit_id: string | null
  user: {
    login: string
  } | null
}

export type Member = {
  login: string
}
